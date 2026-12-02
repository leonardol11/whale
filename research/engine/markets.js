// Market positions (QUANT_METHODOLOGY §4, §4.1 fields, status, outcome and
// settlement bucket), the mark of open inventory (§3.5, D-33), eligibility
// (§3.4) and the conversion exclusion (§10, D-47).
import { ONE, val } from "./decimal.js";

export const INELIGIBLE_FLAGS = ["null_input", "unmapped_activity", "conversion_unmapped", "unexplained_inventory",
  "redeem_inventory_mismatch", "balance_mismatch", "zero_share_row"];
export const STALE_AFTER_SECONDS = 3600;
export const WIN_MICRO = 10_000n;

// §10: every market of the wallet that belongs to a converted event, or cannot be
// shown not to, is flagged conversion_unmapped. Decided once, at the end.
export function applyConversionExclusions(ledger, ref) {
  const events = ledger.state.conversions;
  if (events.length === 0) return;
  const ids = new Set(events);
  for (const m of ledger.markets.values()) {
    const row = ref.markets.get(m.cid);
    const negRisk = row ? row.neg_risk : null;
    const eventId = row ? row.neg_risk_market_id ?? null : null;
    const isNull = negRisk === null || negRisk === undefined;
    const belongs = isNull
      || ((negRisk === 1 || negRisk === true) && (eventId === null || ids.has(eventId) || ids.has(null)));
    if (belongs) m.flags.add("conversion_unmapped");
  }
}

function outcomeOf(net) {
  if (net >= WIN_MICRO) return "win";
  if (net <= -WIN_MICRO) return "loss";
  return "breakeven";
}

// -> a finished market object with BigInt amounts (converted for output later).
export function finalizeMarket(m, ref, asOf) {
  const cid = m.cid;
  const tokens = [...m.tokens.values()];
  const flags = new Set(m.flags);
  for (const t of tokens) for (const f of t.flags) flags.add(f);
  if (ref.metadataMissing(cid)) flags.add("metadata_missing");

  const cashNet = m.nNullCash > 0 ? null : m.cashKnown;
  const base = {
    condition_id: cid,
    cash_net: cashNet,
    cash_known: m.cashKnown,
    n_null_cash: m.nNullCash,
    unallocated_cash: m.unallocatedNull ? null : m.unallocated,
    fees_estimated: m.fees.value,
    fees_n_null: m.fees.nNull,
  };

  if (m.unknown) {
    const status = "unknown";
    return {
      ...base,
      gross_cost: null, carried_cost: null, cost_open: null, realized: null, ubp: null,
      open_value: null, source: null, reason: null, stale: false, full_set_value: null,
      unredeemed: null, unrealized: null, net: null, status, outcome: null, bucket: null,
      eligible: false, flags, episodes: null, monthly: new Map(), unredeemedMonth: undefined,
      settlementKnown: false, heldAtEnd: null,
    };
  }

  let costOpen = 0n;
  let realized = 0n;
  let ubp = 0n;
  for (const t of tokens) {
    costOpen += t.C;
    realized += t.R;
    if (ubp !== null) ubp = t.P === null ? null : ubp + t.P;
  }
  const held = tokens.filter(t => t.S > 0n);
  const payout = ref.payout(cid);
  let openValue;
  let source = null;
  let reason = null;
  let stale = false;
  let fullSetValue = null;
  let status;
  let settledHeld = false;

  if (held.length === 0) {
    openValue = 0n;
    source = "none";
    status = "closed";
  } else if (payout.state === "known") {
    let ov = 0n;
    for (const t of held) {
      const p = ref.tokenPayout(cid, t.tokenId);
      if (p === null) { ov = null; break; }
      ov += val(t.S, p);
    }
    if (ov === null) {
      // A held token whose outcome index is unknown: its payout cannot be read.
      openValue = null;
      reason = "payout_unknown";
      flags.add("payout_unknown");
      status = "payout_unknown";
    } else {
      openValue = ov;
      source = "settlement";
      flags.add("unredeemed");
      status = "closed";
      settledHeld = true;
    }
  } else if (payout.state === "unknown") {
    openValue = null;
    reason = "payout_unknown";
    flags.add("payout_unknown");
    status = "payout_unknown";
  } else {
    status = "open";
    const list = ref.tokenList(cid);
    let F = 0n;
    if (list !== null) {
      F = null;
      for (const id of list) {
        const s = m.tokens.get(id)?.S ?? 0n;
        if (F === null || s < F) F = s;
      }
      fullSetValue = F; // F full sets are worth F micro-dollars
    }
    const pr = ref.prices(cid);
    let rest = 0n;
    let usedPrice = false;
    let noPrice = false;
    for (const t of held) {
      const remaining = t.S - F;
      if (remaining === 0n) continue;
      const i = ref.indexOf(cid, t.tokenId);
      const p = pr.ok && i !== null ? pr.prices[i] ?? null : null;
      if (p === null) { noPrice = true; continue; }
      usedPrice = true;
      if (p.truncated) flags.add("price_truncated");
      rest += val(remaining, p.micro);
    }
    if (noPrice) {
      openValue = null;
      reason = "no_price";
      flags.add("no_price");
    } else {
      openValue = F + rest;
      source = usedPrice ? (F > 0n ? "full_set+price" : "price") : "full_set";
      if (usedPrice && asOf - pr.fetchedAt > STALE_AFTER_SECONDS) {
        stale = true;
        flags.add("stale_price");
      }
    }
  }

  const unredeemed = source === "settlement" ? openValue - costOpen : 0n;
  let unrealized;
  if (openValue === null) unrealized = null;
  else if (source === "price" || source === "full_set" || source === "full_set+price") unrealized = openValue - costOpen;
  else unrealized = 0n;

  const eligible = !INELIGIBLE_FLAGS.some(f => flags.has(f));
  const net = eligible && unrealized !== null && ubp !== null ? realized + unredeemed + unrealized : null;
  const carriedCost = m.redeemCostOut + (settledHeld ? costOpen : 0n);

  let outcome = null;
  let bucket = null;
  if (eligible && status === "closed" && net !== null) {
    outcome = outcomeOf(net);
    const carried = tokens.filter(t => t.carried || (settledHeld && t.S > 0n));
    if (carried.length === 0) {
      bucket = "exited";
    } else if (carriedCost * 100n < m.grossCost) {
      bucket = "exited";
      flags.add("dust_carried");
    } else if (payout.state !== "known") {
      bucket = "payout_unknown";
    } else if (payout.settlement.kind === "split") {
      bucket = "payout_split";
    } else {
      const pays = carried.map(t => ref.tokenPayout(cid, t.tokenId));
      if (pays.some(p => p === null)) bucket = "payout_unknown";
      else if (pays.every(p => p === ONE)) bucket = "payout_1";
      else if (pays.every(p => p === 0n)) bucket = "payout_0";
      else bucket = "payout_mixed";
    }
  }

  let episodes = null;
  if (eligible) {
    episodes = m.episodes.map(e => ({ ...e }));
    if (m.ep) {
      if (settledHeld) { // a known payout readable for every held token
        const closedAt = payout.settlement.closed_at ?? null;
        episodes.push({
          opened_ts: m.ep.opened_ts,
          closed_ts: closedAt === null ? null : Math.max(closedAt, m.ep.lastTs),
          ended_by: "settlement", gross: m.ep.gross, realized: m.ep.realized, unredeemed,
        });
      } else {
        episodes.push({ opened_ts: m.ep.opened_ts, closed_ts: null, ended_by: null, gross: m.ep.gross, realized: m.ep.realized, unredeemed: 0n });
      }
    }
  }

  // Monthly dating of the unredeemed result (§5.4): the agreed settlement's
  // closed_at, else undated (null month).
  let unredeemedMonth;
  if (source === "settlement") {
    const at = ref.agreeClosedAt(cid);
    unredeemedMonth = at === null ? null : new Date(at * 1000).toISOString().slice(0, 7);
  }

  return {
    ...base,
    gross_cost: m.grossCost, carried_cost: carriedCost, cost_open: costOpen, realized, ubp,
    open_value: openValue, source, reason, stale, full_set_value: fullSetValue,
    unredeemed, unrealized, net, status, outcome, bucket, eligible, flags, episodes,
    monthly: m.monthly, unredeemedMonth, settlementKnown: payout.state === "known", heldAtEnd: held.length > 0,
  };
}
