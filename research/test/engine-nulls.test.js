// Property-style test over generated small histories (seeded PRNG written here,
// no dependency): QUANT_METHODOLOGY §1 principle 2 and §2.2.
//   - no aggregate returns a number when it has no non-null input;
//   - a NULL size or usdc_size never becomes 0 anywhere in the output;
//   - every excluded or unvalued market is counted in the matching n_* field.
import { describe, expect, test } from "bun:test";
import { runEngine } from "../engine/engine.js";

function mulberry(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const W = "0x00000000000000000000000000000000000000a1";

function generate(seed) {
  const rnd = mulberry(seed);
  const pick = a => a[Math.floor(rnd() * a.length)];
  const nMarkets = 1 + Math.floor(rnd() * 5);
  const markets = [], outcome_tokens = [], settlements = [];
  for (let i = 1; i <= nMarkets; i++) {
    const cid = `0xc0${i}`;
    const meta = rnd() < 0.85;
    const closed = rnd() < 0.5;
    markets.push({ condition_id: cid, metadata_status: meta ? "ok" : "missing", closed: meta ? (closed ? 1 : 0) : null, final: closed ? 1 : 0,
      neg_risk: meta ? 0 : null, outcome_prices_json: meta && rnd() < 0.8 ? JSON.stringify(["0.4", "0.6"]) : null,
      fetched_at: rnd() < 0.8 ? 1796125800 : 1790000000 });
    if (meta) for (const k of [0, 1]) outcome_tokens.push({ token_id: `${i}0${k + 1}`, condition_id: cid, outcome_index: k });
    if (meta && closed && rnd() < 0.8) {
      settlements.push({ condition_id: cid, status: pick(["agree", "agree", "agree", "conflict", "unconfirmed"]), kind: "binary",
        payouts_json: rnd() < 0.5 ? '["1","0"]' : '["0","1"]', tokens_payouts_json: null, closed_at: rnd() < 0.8 ? 1791000000 : null });
    }
  }
  const nullable = (v, p = 0.12) => (rnd() < p ? null : v);
  const activity = [];
  const n = 1 + Math.floor(rnd() * 14);
  let ts = 1790000000;
  for (let s = 1; s <= n; s++) {
    ts += Math.floor(rnd() * 5000);
    const i = 1 + Math.floor(rnd() * nMarkets);
    const cid = `0xc0${i}`;
    const tok = `${i}0${1 + Math.floor(rnd() * 2)}`;
    const size = pick([0, 1000000, 2500000, 10000000, 33333333]);
    const usdc = pick([0, 400000, 1000000, 5000000, 12345678]);
    const r = rnd();
    let row;
    if (r < 0.45) row = { type: "TRADE", side: rnd() < 0.65 ? "BUY" : "SELL", condition_id: cid, token_id: tok, outcome_index: 0, size_micro: nullable(size), usdc_size_micro: nullable(usdc), price: rnd() < 0.9 ? 0.4 : null };
    else if (r < 0.55) row = { type: rnd() < 0.5 ? "SPLIT" : "MERGE", side: null, condition_id: cid, token_id: null, outcome_index: 999, size_micro: nullable(size), usdc_size_micro: nullable(size), price: 0 };
    else if (r < 0.70) {
      const shape = rnd();
      row = { type: "REDEEM", side: null, condition_id: cid, token_id: shape < 0.5 ? tok : null, outcome_index: shape < 0.5 ? 0 : shape < 0.75 ? 999 : 1, size_micro: nullable(size), usdc_size_micro: nullable(usdc), price: 0 };
    } else if (r < 0.80) row = { type: pick(["MAKER_REBATE", "YIELD", "REWARD"]), side: null, condition_id: null, token_id: null, outcome_index: 999, size_micro: usdc, usdc_size_micro: nullable(usdc), price: 0 };
    else if (r < 0.90) {
      const f = pick([["DEPOSIT", null], ["WITHDRAWAL", null], ["TIP", "IN"], ["TIP", "OUT"]]);
      row = { type: f[0], side: f[1], condition_id: null, token_id: null, outcome_index: 999, size_micro: usdc, usdc_size_micro: nullable(usdc), price: 0 };
    } else row = { type: pick(["CONVERSION", "MIGRATION"]), side: null, condition_id: rnd() < 0.5 ? cid : null, token_id: null, outcome_index: 999, size_micro: size, usdc_size_micro: nullable(usdc), price: 0 };
    activity.push({ seq: s, ts, ...row });
  }
  return { wallet: W, as_of: 1796126400, activity, markets, outcome_tokens, settlements, positions_snapshot: null, user_stats: null };
}

const CASES = 3000;
const nn = v => v !== null && v !== undefined;

// Every aggregate with its count of non-null inputs (as the output reports them,
// or recomputed from the output's markets).
function aggregateChecks(o) {
  const w = o.wallet;
  const ms = Object.values(o.markets);
  const E = ms.filter(m => m.eligible);
  const K = E.filter(m => m.status === "closed");
  const ex = ms.filter(m => !m.eligible);
  const checks = [
    ["excluded_cash_known_micro", w.excluded_cash_known_micro, ex.filter(m => nn(m.cash_known_micro)).length],
    ["realized_cash_pnl_micro", w.realized_cash_pnl_micro, E.length],
    ["unredeemed_pnl_micro", w.unredeemed_pnl_micro, E.length],
    ["realized_pnl_micro", w.realized_pnl_micro, E.length],
    ["unrealized_pnl_micro", w.unrealized_pnl_micro, w.unrealized_n - w.unrealized_n_null],
    ["unvalued_cost_micro", w.unvalued_cost_micro, w.unrealized_n_null],
    ["income_micro", w.income_micro, w.income_n - w.income_n_null],
    ["fees_estimated_micro", w.fees_estimated_micro, w.fees_n - w.fees_n_null],
    ["funding.net_micro", w.funding.net_micro, w.funding.n - w.funding.n_null],
    ["unmapped_cash_abs_micro", w.unmapped_cash_abs_micro, Object.values(w.unmapped_types).reduce((a, b) => a + b, 0) - w.unmapped_cash_n_null],
    ["trading_pnl_micro", w.trading_pnl_micro, (nn(w.realized_pnl_micro) ? 1 : 0) + (nn(w.unrealized_pnl_micro) ? 1 : 0)],
    ["net_pnl_micro", w.net_pnl_micro, (nn(w.trading_pnl_micro) ? 1 : 0) + (nn(w.income_micro) ? 1 : 0)],
    ["profit_factor.gross_win_micro", w.profit_factor.gross_win_micro, K.length],
    ["roi.on_cost.pnl_micro", w.roi.on_cost.pnl_micro, K.length],
    ["roi.on_peak_capital.pnl_micro", w.roi.on_peak_capital.pnl_micro, E.filter(m => nn(m.net_pnl_micro)).length],
    ["roi.unvalued_cost_micro", w.roi.unvalued_cost_micro, w.roi.n_unvalued],
    ["concentration.top1_pnl_micro", w.concentration.top1_pnl_micro, K.length],
    ["monthly_undated_pnl_micro", w.monthly_undated_pnl_micro, null],
  ];
  for (const [line, a] of Object.entries(w.income)) checks.push([`income.${line}`, a.micro, a.n - a.n_null]);
  for (const [b, x] of Object.entries(w.settlement_breakdown)) {
    checks.push([`settlement_breakdown.${b}.net_pnl_micro`, x.net_pnl_micro, x.n]);
    checks.push([`settlement_breakdown.${b}.gross_cost_micro`, x.gross_cost_micro, x.n]);
  }
  return checks;
}

describe("null handling over generated histories", () => {
  test(`${CASES} seeded histories`, () => {
    const problems = [];
    let nullRows = 0, nullMarkets = 0, emptyAggs = 0;
    for (let seed = 1; seed <= CASES && problems.length < 20; seed++) {
      const input = generate(seed);
      const o = runEngine(structuredClone(input));
      const where = `seed ${seed}`;
      const ms = Object.entries(o.markets);

      // 1. No aggregate is a number without a non-null input.
      for (const [name, value, nonNullInputs] of aggregateChecks(o)) {
        if (nonNullInputs === null) continue;
        if (nonNullInputs === 0) {
          emptyAggs++;
          if (value !== null) problems.push(`${where}: ${name} = ${value} with no non-null input`);
        } else if (value === null) {
          problems.push(`${where}: ${name} is null with ${nonNullInputs} non-null inputs`);
        }
      }
      for (const mo of o.wallet.monthly) if (mo.realized_pnl_micro === null && mo.income_micro === null) problems.push(`${where}: empty month ${mo.month}`);

      // 2. A NULL size or usdc_size never becomes 0.
      for (const r of input.activity) {
        if (!["TRADE", "SPLIT", "MERGE", "REDEEM"].includes(r.type) || (r.type === "TRADE" && !["BUY", "SELL"].includes(r.side))) continue;
        if (r.condition_id === null) continue;
        const sizeNull = r.size_micro === null;
        const cashNull = r.usdc_size_micro === null;
        if (!sizeNull && !cashNull) continue;
        const m = o.markets[r.condition_id];
        // A REDEEM without a token whose size is NULL does not read size (§2.3):
        // nothing is unknown from that NULL.
        if (sizeNull && !cashNull && r.type === "REDEEM" && r.token_id === null) continue;
        // A zero-share, zero-cash row is a no-op; NULL size is never zero shares.
        nullRows++;
        if (!m) { problems.push(`${where}: seq ${r.seq} has a NULL input and its market ${r.condition_id} vanished`); continue; }
        // A NULL-cash REDEEM without a token that found nothing held, or a NULL-size
        // row in a market already unknown, still leaves the market unknown.
        if (m.status !== "unknown" || m.eligible !== false || m.net_pnl_micro !== null || m.realized_pnl_micro !== null || m.gross_cost_micro !== null) {
          problems.push(`${where}: market ${r.condition_id} with a NULL input reads ${JSON.stringify({ status: m.status, net: m.net_pnl_micro, realized: m.realized_pnl_micro })}`);
        }
        if (cashNull && (m.cash_net_micro !== null || m.n_null_cash < 1)) problems.push(`${where}: market ${r.condition_id} cash_net ${m.cash_net_micro} despite NULL usdc_size at seq ${r.seq}`);
        if (sizeNull && r.token_id !== null && r.type !== "REDEEM" && o.tokens[r.token_id]?.shares_micro !== null) {
          problems.push(`${where}: token ${r.token_id} shares ${o.tokens[r.token_id]?.shares_micro} after a NULL size`);
        }
      }
      for (const [, m] of ms) if (m.status === "unknown") nullMarkets++;
      for (const r of input.activity) {
        if (r.usdc_size_micro !== null) continue;
        if (["MAKER_REBATE", "YIELD", "REWARD"].includes(r.type) && !(o.wallet.income[r.type]?.n_null >= 1)) problems.push(`${where}: NULL income cash not counted`);
        if (["DEPOSIT", "WITHDRAWAL", "TIP"].includes(r.type) && !(o.wallet.funding.n_null >= 1)) problems.push(`${where}: NULL funding cash not counted`);
      }

      // 3. Every excluded or unvalued market is counted.
      const vals = ms.map(([, m]) => m);
      const w = o.wallet;
      const E = vals.filter(m => m.eligible);
      const counts = {
        n_markets: [w.n_markets, vals.length],
        n_excluded: [w.n_excluded, vals.filter(m => !m.eligible).length],
        win_rate_n_excluded: [w.win_rate.n_excluded, vals.filter(m => !m.eligible).length],
        unrealized_n_null: [w.unrealized_n_null, E.filter(m => (m.status === "open" || m.status === "payout_unknown") && m.unrealized_pnl_micro === null).length],
        roi_n_unvalued: [w.roi.n_unvalued, E.filter(m => m.net_pnl_micro === null).length],
        partition: [w.n_markets, w.win_rate.wins + w.win_rate.losses + w.win_rate.breakeven + w.win_rate.n_excluded + w.win_rate.n_open + w.win_rate.n_payout_unknown],
        excluded_cash_n_null: [w.excluded_cash_n_null, vals.filter(m => !m.eligible && m.n_null_cash > 0).length],
      };
      for (const [k, [a, b]] of Object.entries(counts)) if (a !== b) problems.push(`${where}: ${k} ${a} != ${b}`);
      if (w.net_pnl_complete && (w.n_excluded > 0 || w.unrealized_n_null > 0)) problems.push(`${where}: net_pnl_complete with exclusions or unvalued markets`);
      if (!o.identity.holds) problems.push(`${where}: identity failed ${JSON.stringify(o.identity.failures)}`);
    }
    console.log(`null property: ${CASES} histories, ${nullRows} rows with a NULL input checked, ${nullMarkets} unknown markets, ${emptyAggs} empty aggregates checked null`);
    expect(problems).toEqual([]);
    expect(nullRows).toBeGreaterThan(500);
    expect(emptyAggs).toBeGreaterThan(5000);
  });
});
