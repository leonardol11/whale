// Reference data for one run (QUANT_METHODOLOGY §2.1 "Reference data", §2.4
// settlement source, §3.5 price source). Pure lookups over the input's
// `markets`, `outcome_tokens` and `settlements` arrays; nothing here reads a row
// of activity.
//
// Payouts come only from a settlement with status 'agree' whose vector is a
// valid settlement vector (§2.4). `markets.payouts_json`,
// `markets.outcome_prices_json` of a closed market and
// `outcome_tokens.payout_micro` are never read as payouts.
import { ONE, toMicro } from "./decimal.js";

function parseJsonArray(text) {
  if (typeof text !== "string") return null;
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function buildReference(input) {
  const markets = new Map();
  for (const m of input.markets ?? []) markets.set(m.condition_id, m);

  const tokens = new Map(); // token_id -> { condition_id, outcome_index }
  const byCondition = new Map(); // condition_id -> [{ token_id, outcome_index }]
  for (const t of input.outcome_tokens ?? []) {
    tokens.set(t.token_id, { condition_id: t.condition_id, outcome_index: t.outcome_index });
    if (!byCondition.has(t.condition_id)) byCondition.set(t.condition_id, []);
    byCondition.get(t.condition_id).push(t);
  }

  const settlements = new Map();
  for (const s of input.settlements ?? []) settlements.set(s.condition_id, s);

  // §2.2: the token list of a condition must have at least two tokens with
  // indices 0..n-1. -> array of token ids by outcome index, or null (unknown).
  const listCache = new Map();
  function tokenList(cid) {
    if (listCache.has(cid)) return listCache.get(cid);
    const rows = byCondition.get(cid) ?? [];
    let list = null;
    if (rows.length >= 2) {
      const arr = new Array(rows.length).fill(null);
      let ok = true;
      for (const r of rows) {
        const i = r.outcome_index;
        if (!Number.isInteger(i) || i < 0 || i >= rows.length || arr[i] !== null) { ok = false; break; }
        arr[i] = r.token_id;
      }
      if (ok) list = arr;
    }
    listCache.set(cid, list);
    return list;
  }

  // The token of (condition, outcome_index), or null.
  function tokenAt(cid, index) {
    for (const r of byCondition.get(cid) ?? []) if (r.outcome_index === index) return r.token_id;
    return null;
  }

  // Outcome index of a token within the given condition, or null when the token
  // is unknown to Gamma or belongs to another condition.
  function indexOf(cid, tokenId) {
    const t = tokens.get(tokenId);
    return t && t.condition_id === cid ? t.outcome_index : null;
  }

  // §2.4 -> { state: 'known' | 'unknown' | 'none', vector, settlement }
  //   known    agree settlement with a valid vector
  //   unknown  settlement not 'agree', an invalid vector, or a closed/final market without a settlement row
  //   none     the market is not settled as far as the data says (open)
  const payoutCache = new Map();
  function payout(cid) {
    if (payoutCache.has(cid)) return payoutCache.get(cid);
    const s = settlements.get(cid) ?? null;
    const m = markets.get(cid) ?? null;
    let res;
    if (s) {
      let vector = null;
      if (s.status === "agree") {
        const raw = parseJsonArray(s.payouts_json);
        if (raw && raw.length > 0) {
          const v = raw.map(x => {
            const c = (typeof x === "string" || typeof x === "number") ? toMicro(x, "exact") : null;
            return c && c.micro >= 0n && c.micro <= ONE ? c.micro : null;
          });
          const sum = v.reduce((a, x) => (a === null || x === null ? null : a + x), 0n);
          const list = tokenList(cid);
          if (sum === ONE && (list === null || list.length === v.length)) vector = v;
        }
      }
      res = vector ? { state: "known", vector, settlement: s } : { state: "unknown", vector: null, settlement: s };
    } else if (m && (m.closed === 1 || m.final === 1 || m.closed === true || m.final === true)) {
      res = { state: "unknown", vector: null, settlement: null };
    } else {
      res = { state: "none", vector: null, settlement: null };
    }
    payoutCache.set(cid, res);
    return res;
  }

  // Payout of one token, or null (payout not known, or token index unknown).
  function tokenPayout(cid, tokenId) {
    const p = payout(cid);
    if (p.state !== "known") return null;
    const i = indexOf(cid, tokenId);
    return i === null ? null : (p.vector[i] ?? null);
  }

  // settlements.closed_at when the settlement is 'agree' (§5.4 dating, §4 episodes).
  function agreeClosedAt(cid) {
    const s = settlements.get(cid);
    return s && s.status === "agree" && s.closed_at !== null && s.closed_at !== undefined ? s.closed_at : null;
  }

  // §3.5 price source: Gamma outcomePrices stored with the market, as of fetched_at.
  // -> { ok: false } or { ok: true, prices: [ {micro, truncated} | null ], fetchedAt }
  const priceCache = new Map();
  function prices(cid) {
    if (priceCache.has(cid)) return priceCache.get(cid);
    const m = markets.get(cid);
    let res = { ok: false };
    if (m && m.metadata_status !== "missing" && m.outcome_prices_json != null && m.fetched_at != null) {
      const raw = parseJsonArray(m.outcome_prices_json);
      if (raw) {
        res = {
          ok: true,
          fetchedAt: m.fetched_at,
          prices: raw.map(x => {
            if (typeof x !== "string" && typeof x !== "number") return null;
            const c = toMicro(x, "trunc");
            if (!c || c.micro < 0n || c.micro > ONE) return null;
            return { micro: c.micro, truncated: !c.exact };
          }),
        };
      }
    }
    priceCache.set(cid, res);
    return res;
  }

  function metadataMissing(cid) {
    const m = markets.get(cid);
    return !m || m.metadata_status === "missing";
  }

  return { markets, tokens, settlements, tokenList, tokenAt, indexOf, payout, tokenPayout, agreeClosedAt, prices, metadataMissing };
}
