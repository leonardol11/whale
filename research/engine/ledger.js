// The ledger: activity rows -> entries on token and market state
// (QUANT_METHODOLOGY §2.2 type table and NULL / zero-share / unmapped rules,
// §2.3 the three REDEEM shapes, §3.3 SPLIT and MERGE allocation; the cost
// arithmetic itself is cost-basis.js, §3.2). It also keeps, as it goes, what
// the later steps need from the order of rows: episodes (§4), dated
// realizations for the monthly series (§5.4), the per-row open cost for the
// peak-capital walk (§5.4) and the fee estimate (§5.3).
//
// `record(row)` is the only entry point used by the engine. It counts the row
// once (applied or unmapped, for identity I4) and then calls `apply`. `apply` is
// exported on the ledger object for the fault-injection tests only (to file a
// row a second time without counting it); production code never calls it
// directly.
import { Agg } from "./aggregate.js";
import { acquire, dispose, newTokenState, nullAll } from "./cost-basis.js";
import { ONE, babs, big, notionalFromParts, parseDecimal, val } from "./decimal.js";
import { classify } from "./rows.js";

// UTC 'YYYY-MM' of a unix time, cached per day (one Date and string per day, not per row).
const monthCache = new Map();
const monthOf = ts => {
  const day = Math.floor(ts / 86400);
  let m = monthCache.get(day);
  if (m === undefined) {
    m = new Date(day * 86400 * 1000).toISOString().slice(0, 7);
    if (monthCache.size > 100_000) monthCache.clear();
    monthCache.set(day, m);
  }
  return m;
};
const compact = v => (v <= MAX_SAFE && v >= -MAX_SAFE ? Number(v) : v);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function newMarketState(cid, idx) {
  return {
    cid, idx,
    tokens: new Map(),
    cashKnown: 0n, nCash: 0, nNullCash: 0,
    unallocated: 0n, unallocatedNull: false,
    grossCost: 0n,
    redeemCostOut: 0n,
    unknown: false, // figures null (§2.2 null_input / unmapped_activity)
    allNull: false, // every token of the market unknown (a row that names no token)
    poisonFlags: new Set(),
    flags: new Set(),
    held: false,
    episodes: [],
    ep: null,
    monthly: new Map(),
    fees: new Agg(),
    fromSnapshotOnly: false,
  };
}

// Equal allocation of U over n tokens, spare micro-dollars to the lowest indices (§3.3).
function equalParts(U, n) {
  if (U === null) return new Array(n).fill(null);
  const N = BigInt(n);
  const base = U / N; // U >= 0 on every mapped row; see the report for negative values
  const r = U - base * N;
  return Array.from({ length: n }, (_, i) => (BigInt(i) < r ? base + 1n : base));
}

export function createLedger(ref) {
  const markets = new Map();
  const marketList = [];
  const st = {
    nApplied: 0,
    nUnmapped: 0,
    unmappedTypes: {},
    unmappedCashAbs: new Agg(),
    conversions: [],
    unattributed: new Agg(),
    nUnattributed: 0,
    incomeLines: new Map(),
    incomeAll: new Agg(),
    incomeEvents: [],
    funding: { deposits: new Agg(), withdrawals: new Agg(), tipsIn: new Agg(), tipsOut: new Agg(), net: new Agg(), nNull: 0 },
    fees: new Agg(),
    // Peak-capital walk (§5.4): one entry per row that touched a market.
    peak: { m: [], ts: [], cost: [], risk: [] },
  };

  function getMarket(cid) {
    let m = markets.get(cid);
    if (!m) {
      m = newMarketState(cid, marketList.length);
      markets.set(cid, m);
      marketList.push(m);
    }
    return m;
  }

  function getToken(m, tokenId) {
    let t = m.tokens.get(tokenId);
    if (!t) {
      t = newTokenState(tokenId, m.cid);
      if (m.allNull) {
        nullAll(t);
        for (const f of m.poisonFlags) t.flags.add(f);
      }
      m.tokens.set(tokenId, t);
    }
    t.hasEntry = true;
    return t;
  }

  const cash = (m, signed) => {
    m.nCash++;
    if (signed === null) m.nNullCash++;
    else m.cashKnown += signed;
  };
  const markUnknown = (m, flag) => {
    m.unknown = true;
    m.flags.add(flag);
  };
  // Every token of the market unknown from here on (row names no token, or unmapped).
  function poisonMarket(m, flag) {
    markUnknown(m, flag);
    m.allNull = true;
    m.poisonFlags.add(flag);
    for (const t of m.tokens.values()) {
      nullAll(t);
      t.flags.add(flag);
    }
  }
  // U NULL on a row that moves shares: cost and realized of the token unknown (§2.2).
  function cashUnknown(m, t) {
    t.C = null;
    t.R = null;
    t.flags.add("null_input");
    markUnknown(m, "null_input");
  }

  function acq(ctx, t, q, c) {
    acquire(t, q, c);
    if (c !== null) ctx.grossCost += c;
  }
  function disp(ctx, t, q, p, redeem) {
    const r0 = t.R;
    const res = dispose(t, q, p);
    if (r0 !== null && t.R !== null) ctx.realized += t.R - r0;
    ctx.realizedEvent = true;
    if (redeem) {
      t.carried = true;
      if (res.costOut !== null) ctx.m.redeemCostOut += res.costOut;
    }
    return res;
  }

  // Parsed price text per distinct price value, for this run only.
  const priceText = new Map();
  function feeEstimate(kind, Q, U, price) {
    if (Q === null || U === null || price === null || price === undefined) return null;
    if (Q === 0n && U !== 0n) return null;
    let d = priceText.get(price);
    if (d === undefined) {
      d = parseDecimal(price);
      priceText.set(price, d);
    }
    const notional = d === null ? null : notionalFromParts(Q, d);
    if (notional === null) return null;
    return kind === "BUY" ? U - notional : notional - U;
  }

  function unattributed(signed) {
    st.unattributed.add(signed);
    st.nUnattributed++;
    return null;
  }

  // A TRADE, SPLIT, MERGE or token-level REDEEM row with Q = 0 (§2.2, D-41, D-51).
  function zeroShare(cid, tokenId, signed) {
    if (signed === 0n) return null; // no-op: no entry, no token, no market
    const m = getMarket(cid);
    const ctx = { m, realized: 0n, realizedEvent: false, grossCost: 0n, wasHeld: m.held };
    cash(m, signed);
    const t = tokenId != null ? getToken(m, tokenId) : null;
    m.flags.add("zero_share_row");
    if (t) t.flags.add("zero_share_row");
    if (signed === null) {
      markUnknown(m, "null_input");
      m.unallocatedNull = true;
      if (t) t.flags.add("null_input");
    } else {
      m.unallocated += signed;
    }
    return ctx;
  }

  // Apply one row of a mapped type. -> the row context (its market), or null for
  // rows that touch no market (wallet-level, unattributed, no-op).
  function apply(row, cls) {
    const Q = big(row.size_micro);
    const U = big(row.usdc_size_micro);
    const kind = cls.kind;

    if (kind === "INCOME") {
      if (!st.incomeLines.has(row.type)) st.incomeLines.set(row.type, new Agg());
      st.incomeLines.get(row.type).add(U);
      st.incomeAll.add(U);
      if (U !== null) st.incomeEvents.push({ ts: row.ts, U });
      return null;
    }
    if (kind === "FUNDING") {
      const f = st.funding;
      const line = { deposit: f.deposits, withdrawal: f.withdrawals, tip_in: f.tipsIn, tip_out: f.tipsOut }[cls.funding];
      line.add(U);
      const negative = cls.funding === "withdrawal" || cls.funding === "tip_out";
      f.net.add(U === null ? null : negative ? -U : U);
      if (U === null) f.nNull++;
      return null;
    }

    const inflow = kind === "SELL" || kind === "MERGE" || kind === "REDEEM";
    const signed = U === null ? null : inflow ? U : -U;

    if (kind === "BUY" || kind === "SELL") {
      const fee = feeEstimate(kind, Q, U, row.price);
      st.fees.add(fee);
      const cid = row.condition_id ?? (row.token_id != null ? ref.tokens.get(row.token_id)?.condition_id ?? null : null);
      if (cid === null) return unattributed(signed);
      if (Q === 0n) {
        const ctx = zeroShare(cid, row.token_id, signed);
        if (ctx) ctx.m.fees.add(fee);
        return ctx;
      }
      const m = getMarket(cid);
      const ctx = { m, realized: 0n, realizedEvent: false, grossCost: 0n, wasHeld: m.held };
      cash(m, signed);
      m.fees.add(fee);
      if (row.token_id == null) {
        poisonMarket(m, "null_input");
        return ctx;
      }
      const t = getToken(m, row.token_id);
      if (Q === null) {
        nullAll(t);
        t.flags.add("null_input");
        markUnknown(m, "null_input");
        return ctx;
      }
      if (U === null) cashUnknown(m, t);
      if (kind === "BUY") {
        acq(ctx, t, Q, U);
        if (U !== null) m.grossCost += U;
      } else {
        disp(ctx, t, Q, U, false);
      }
      return ctx;
    }

    if (kind === "SPLIT" || kind === "MERGE") {
      const cid = row.condition_id ?? null;
      if (cid === null) return unattributed(signed);
      if (Q === 0n) return zeroShare(cid, null, signed);
      const m = getMarket(cid);
      const ctx = { m, realized: 0n, realizedEvent: false, grossCost: 0n, wasHeld: m.held };
      cash(m, signed);
      const list = ref.tokenList(cid);
      if (Q === null || list === null) {
        poisonMarket(m, "null_input");
        return ctx;
      }
      if (U !== null && Q !== U) m.flags.add("split_size_cash_differ");
      const parts = equalParts(U, list.length);
      list.forEach((tokenId, i) => {
        const t = getToken(m, tokenId);
        t.flags.add("basis_allocated");
        if (U === null) cashUnknown(m, t);
        if (kind === "SPLIT") acq(ctx, t, Q, parts[i]);
        else disp(ctx, t, Q, parts[i], false);
      });
      if (kind === "SPLIT" && U !== null) m.grossCost += U;
      return ctx;
    }

    // REDEEM (§2.3)
    if (row.token_id != null) {
      const cid = row.condition_id ?? ref.tokens.get(row.token_id)?.condition_id ?? null;
      if (cid === null) return unattributed(signed);
      if (Q === 0n) return zeroShare(cid, row.token_id, signed);
      const m = getMarket(cid);
      const ctx = { m, realized: 0n, realizedEvent: false, grossCost: 0n, wasHeld: m.held };
      cash(m, signed);
      const t = getToken(m, row.token_id);
      if (Q === null) {
        nullAll(t);
        t.flags.add("null_input");
        markUnknown(m, "null_input");
        return ctx;
      }
      if (U === null) cashUnknown(m, t);
      if (t.S !== null && Q < t.S) t.flags.add("redeem_partial");
      disp(ctx, t, Q, U, true);
      const pay = ref.tokenPayout(cid, row.token_id);
      if (pay === null) t.flags.add("redeem_unverified");
      else if (U !== null && U !== val(Q, pay)) t.flags.add("redeem_cash_mismatch");
      return ctx;
    }

    const cid = row.condition_id ?? null;
    if (cid === null) return unattributed(signed);
    const idx = row.outcome_index;
    const indexOnly = idx !== null && idx !== undefined && idx !== 999;

    if (indexOnly) {
      const tokenId = ref.tokenAt(cid, idx);
      const existing = tokenId === null ? null : markets.get(cid)?.tokens.get(tokenId) ?? null;
      // Nothing held and no cash: nothing happens (§2.3 rule 4); no market is created.
      if (tokenId !== null && U === 0n && (!existing || existing.S === 0n) && !markets.get(cid)?.allNull) return null;
      const m = getMarket(cid);
      const ctx = { m, realized: 0n, realizedEvent: false, grossCost: 0n, wasHeld: m.held };
      cash(m, signed);
      if (tokenId === null) {
        poisonMarket(m, "null_input");
        return ctx;
      }
      const t = getToken(m, tokenId);
      if (t.S === null) return ctx; // already unknown
      const pay = ref.tokenPayout(cid, tokenId);
      if (t.S === 0n) {
        if (U === null) {
          cashUnknown(m, t);
        } else if (U !== 0n) {
          if (t.P !== null) t.P += U;
          t.X = null; // shares were redeemed; the row does not say how many
          t.flags.add("unexplained_inventory");
          m.flags.add("unexplained_inventory");
        }
        if (pay !== null && pay !== ONE) t.flags.add("redeem_shape_unverified");
        return ctx;
      }
      if (U === null) cashUnknown(m, t);
      const S = t.S;
      disp(ctx, t, S, U, true);
      if (pay === null) {
        t.flags.add("redeem_unverified");
      } else {
        if (U !== null && U !== val(S, pay)) {
          t.flags.add("redeem_inventory_mismatch");
          m.flags.add("redeem_inventory_mismatch");
        }
        if (pay !== ONE) t.flags.add("redeem_shape_unverified");
      }
      return ctx;
    }

    // Market-level REDEEM: burn every share held of every outcome token.
    const list = ref.tokenList(cid);
    const prior = markets.get(cid);
    if (list !== null && U === 0n && !(prior?.allNull)) {
      const nothingHeld = list.every(id => {
        const t = prior?.tokens.get(id);
        return !t || t.S === 0n;
      });
      if (nothingHeld) return null; // nothing held and no cash: nothing happens
    }
    const m = getMarket(cid);
    const ctx = { m, realized: 0n, realizedEvent: false, grossCost: 0n, wasHeld: m.held };
    cash(m, signed);
    if (list === null) {
      poisonMarket(m, "null_input");
      return ctx;
    }
    const toks = list.map(id => m.tokens.get(id) ?? null);
    if (toks.some(t => t && t.S === null)) {
      markUnknown(m, "null_input");
      return ctx;
    }
    const held = [];
    let sumS = 0n;
    toks.forEach((t, i) => {
      if (t && t.S > 0n) {
        held.push({ i, t, S: t.S });
        sumS += t.S;
      }
    });
    if (sumS === 0n) {
      if (U === null) {
        markUnknown(m, "null_input");
        m.unallocatedNull = true;
      } else if (U !== 0n) {
        m.unallocated += U;
        m.flags.add("unexplained_inventory");
      }
      return ctx;
    }
    const p = ref.payout(cid);
    const known = p.state === "known";
    const expectedParts = known ? held.map(h => val(h.S, p.vector[h.i])) : null;
    const expected = known ? expectedParts.reduce((a, b) => a + b, 0n) : null;
    let parts;
    if (U === null) {
      parts = held.map(() => null);
    } else if (known && expected === U) {
      parts = expectedParts;
    } else {
      parts = held.map(h => (U * h.S) / sumS); // U >= 0, sumS > 0: floor
      let rest = U - parts.reduce((a, b) => a + b, 0n);
      for (let k = 0; rest > 0n; k = (k + 1) % held.length, rest--) parts[k] += 1n;
      for (const h of held) h.t.flags.add("basis_allocated");
    }
    held.forEach((h, k) => {
      if (U === null) cashUnknown(m, h.t);
      disp(ctx, h.t, h.S, parts[k], true);
    });
    if (known) {
      if (U !== null && U !== expected) {
        for (const h of held) h.t.flags.add("redeem_inventory_mismatch");
        m.flags.add("redeem_inventory_mismatch");
      }
    } else {
      for (const h of held) h.t.flags.add("redeem_unverified");
    }
    return ctx;
  }

  // What the market looks like after a row: held?, open cost, full sets.
  function scan(m) {
    let held = false;
    let cost = null;
    for (const t of m.tokens.values()) {
      if (t.S === null || t.C === null) return { held: false, cost: null, F: 0n };
      if (t.S > 0n) held = true;
      if (t.C !== 0n) cost = cost === null ? t.C : cost + t.C; // no new BigInt for zero terms
    }
    if (cost === null) cost = 0n;
    let F = 0n;
    const list = ref.tokenList(m.cid);
    if (list !== null && held) {
      let min = null;
      for (const id of list) {
        const s = m.tokens.get(id)?.S ?? 0n;
        if (min === null || s < min) min = s;
      }
      F = min;
    }
    return { held, cost, F };
  }

  function after(row, cls, ctx) {
    const m = ctx.m;
    const { held, cost, F } = scan(m);
    if (!m.unknown) {
      // Episodes (§4): flat to flat, tested after every row.
      if (!ctx.wasHeld && held) m.ep = { opened_ts: row.ts, gross: 0n, realized: 0n, lastTs: row.ts };
      if (m.ep) {
        m.ep.gross += ctx.grossCost;
        m.ep.realized += ctx.realized;
        m.ep.lastTs = row.ts;
        if (!held) {
          m.episodes.push({ opened_ts: m.ep.opened_ts, closed_ts: row.ts, ended_by: "flat", gross: m.ep.gross, realized: m.ep.realized, unredeemed: 0n });
          m.ep = null;
        }
      }
      // Monthly (§5.4): a SELL or MERGE realization at the row's time; a REDEEM
      // realization at the agreed settlement's closed_at, else the row's time.
      if (ctx.realizedEvent) {
        const ts = cls.kind === "REDEEM" ? (ref.agreeClosedAt(m.cid) ?? row.ts) : row.ts;
        const key = monthOf(ts);
        m.monthly.set(key, (m.monthly.get(key) ?? 0n) + ctx.realized);
      }
    }
    m.held = held;
    const p = st.peak;
    p.m.push(m.idx);
    p.ts.push(row.ts);
    // Stored as plain numbers when exactly representable (unboxed, far smaller
    // than a BigInt per row); BigInt otherwise. Read back with BigInt(x).
    p.cost.push(compact(cost ?? 0n));
    p.risk.push(compact(cost === null ? 0n : cost > F ? cost - F : 0n));
  }

  function unmapped(row) {
    st.nUnmapped++;
    st.unmappedTypes[row.type] = (st.unmappedTypes[row.type] ?? 0) + 1;
    const U = big(row.usdc_size_micro);
    st.unmappedCashAbs.add(U === null ? null : babs(U));
    if (row.type === "CONVERSION") {
      st.conversions.push(row.condition_id ?? null); // an event id, never a market (§10)
    } else if (row.condition_id != null) {
      const m = getMarket(row.condition_id);
      poisonMarket(m, "unmapped_activity");
      m.nCash++;
      m.nNullCash++; // one unknown cash delta of the market
    }
  }

  function record(row) {
    const cls = classify(row);
    if (cls.kind === "UNMAPPED") {
      unmapped(row);
      return;
    }
    st.nApplied++;
    const ctx = apply(row, cls);
    if (ctx) after(row, cls, ctx);
  }

  // Test hook: file a row without counting it (fault injection, identities test).
  function applyUncounted(row) {
    const cls = classify(row);
    if (cls.kind === "UNMAPPED") return;
    const ctx = apply(row, cls);
    if (ctx) after(row, cls, ctx);
  }

  return {
    record,
    applyUncounted,
    getMarket,
    markets,
    marketList,
    state: st,
  };
}
