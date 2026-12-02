// Wallet metrics (QUANT_METHODOLOGY §5.2 P&L totals, §5.3 fees / income /
// funding, §5.4 rate metrics: win rate with Wilson interval, profit factor, ROI
// variants with the peak-capital walk, settlement breakdown, monthly P&L,
// concentration) and the grade cap (§7). Inputs are finished markets
// (markets.js) and the ledger's wallet-level state. Aggregates follow §1
// principle 2 (aggregate.js).
import { Agg, aggOf, sumComponents } from "./aggregate.js";
import { ratio } from "./decimal.js";

export const Z = 1.959963984540054;
export const BUCKETS = ["payout_1", "payout_0", "payout_split", "payout_mixed", "exited", "payout_unknown"];
const B_FLAGS = ["metadata_missing", "no_price", "payout_unknown", "redeem_unverified", "redeem_cash_mismatch", "redeem_shape_unverified"];

export function wilson(wins, n) {
  if (n === 0) return { rate: null, low: null, high: null };
  const rate = wins / n;
  const z2 = Z * Z;
  const denom = 1 + z2 / n;
  const centre = (rate + z2 / (2 * n)) / denom;
  const half = (Z * Math.sqrt(rate * (1 - rate) / n + z2 / (4 * n * n))) / denom;
  return { rate, low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

// Binary indexed tree over closed_at ranks: sum of current contributions of
// markets still at work at time t (closed_at > t, or no known closing time).
class Fenwick {
  constructor(n) { this.t = new Array(n + 1).fill(0n); this.n = n; }
  add(i, d) { for (i++; i <= this.n; i += i & -i) this.t[i] += d; }
  prefix(i) { let s = 0n; for (; i > 0; i -= i & -i) s += this.t[i]; return s; } // sum of [0, i)
}

// §5.4 peak walk over the ledger entries of the markets of V.
// -> { capital: BigInt|null, risk: BigInt|null }
export function peakCapital(peakLog, finished, inV, closeAt) {
  const vIdx = [];
  for (let i = 0; i < finished.length; i++) if (inV[i]) vIdx.push(i);
  if (vIdx.length === 0) return { capital: null, risk: null };
  // Rank markets by close time; markets that never stop counting go last.
  const INF = Number.POSITIVE_INFINITY;
  const order = vIdx.map(i => ({ i, at: closeAt[i] ?? INF })).sort((a, b) => a.at - b.at);
  const rank = new Map(order.map((o, k) => [o.i, k]));
  const ats = order.map(o => o.at);
  const fc = new Fenwick(order.length);
  const fr = new Fenwick(order.length);
  const curC = new Map();
  const curR = new Map();
  let peakC = null;
  let peakR = null;
  const n = peakLog.m.length;
  for (let j = 0; j < n; j++) {
    const mi = peakLog.m[j];
    if (!inV[mi]) continue;
    const k = rank.get(mi);
    const c = BigInt(peakLog.cost[j]);
    const r = BigInt(peakLog.risk[j]);
    fc.add(k, c - (curC.get(mi) ?? 0n));
    fr.add(k, r - (curR.get(mi) ?? 0n));
    curC.set(mi, c);
    curR.set(mi, r);
    // Markets with closed_at <= t contribute 0: count how many ranks that is.
    const t = peakLog.ts[j];
    let lo = 0;
    let hi = ats.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ats[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    const totalC = fc.prefix(order.length) - fc.prefix(lo);
    const totalR = fr.prefix(order.length) - fr.prefix(lo);
    if (peakC === null || totalC > peakC) peakC = totalC;
    if (peakR === null || totalR > peakR) peakR = totalR;
  }
  return { capital: peakC, risk: peakR };
}

export function walletMetrics({ finished, st, peakLog, ref, nRowsWithoutWallet }) {
  const E = finished.filter(m => m.eligible);
  const K = E.filter(m => m.status === "closed");
  const excluded = finished.filter(m => !m.eligible);

  const realizedCash = aggOf(E, m => m.realized).value;
  const unredeemed = aggOf(E, m => m.unredeemed).value;
  const realized = E.length === 0 ? null : realizedCash + unredeemed;
  const openSet = E.filter(m => m.status === "open" || m.status === "payout_unknown");
  const unrealAgg = aggOf(openSet, m => m.unrealized);
  const staleSet = openSet.filter(m => m.flags.has("stale_price"));
  const staleAgg = aggOf(staleSet, m => m.unrealized);
  const unvaluedSet = openSet.filter(m => m.unrealized === null);
  const income = st.incomeAll.value;
  const trading = sumComponents(realized, unrealAgg.value);
  const net = sumComponents(trading, income);

  // §5.4 win rate over K
  let wins = 0, losses = 0, breakeven = 0;
  for (const m of K) {
    if (m.outcome === "win") wins++;
    else if (m.outcome === "loss") losses++;
    else breakeven++;
  }
  const w = wilson(wins, wins + losses);

  // Profit factor
  let gw = null, gl = null;
  if (K.length > 0) {
    gw = 0n; gl = 0n;
    for (const m of K) {
      if (m.net > 0n) gw += m.net;
      else if (m.net < 0n) gl -= m.net;
    }
  }
  const pf = {
    gross_win_micro: gw, gross_loss_micro: gl,
    value: K.length === 0 || gl === 0n ? null : ratio(gw, gl),
    reason: K.length === 0 ? "no_closed_positions" : gl === 0n ? "no_losses" : null,
  };

  // ROI
  const kPnl = aggOf(K, m => m.net).value;
  const kCost = aggOf(K, m => m.gross_cost).value;
  const inV = finished.map(m => m.eligible && m.net !== null);
  const V = finished.filter((_, i) => inV[i]);
  const vPnl = aggOf(V, m => m.net).value;
  const closeAt = finished.map(m => (m.settlementKnown ? ref.payout(m.condition_id).settlement.closed_at ?? null : null));
  const peaks = peakCapital(peakLog, finished, inV, closeAt);
  const unvaluedE = E.filter(m => m.net === null);
  const roi = {
    on_cost: { pnl_micro: kPnl, cost_micro: kCost, value: ratio(kPnl, kCost) },
    on_peak_capital: { pnl_micro: vPnl, peak_micro: peaks.capital, value: ratio(vPnl, peaks.capital) },
    on_peak_risk_capital: { pnl_micro: vPnl, peak_micro: peaks.risk, value: ratio(vPnl, peaks.risk) },
    n_unvalued: unvaluedE.length,
    unvalued_cost_micro: aggOf(unvaluedE, m => m.cost_open).value,
  };

  // Settlement breakdown
  const breakdown = {};
  for (const b of BUCKETS) {
    const ms = K.filter(m => m.bucket === b);
    breakdown[b] = {
      n: ms.length,
      net_pnl_micro: aggOf(ms, m => m.net).value,
      gross_cost_micro: aggOf(ms, m => m.gross_cost).value,
      wins: ms.filter(m => m.outcome === "win").length,
      losses: ms.filter(m => m.outcome === "loss").length,
      breakeven: ms.filter(m => m.outcome === "breakeven").length,
    };
  }

  // Monthly (§5.4, D-36, D-52)
  const months = new Map(); // month -> { realized: BigInt|null, income: BigInt|null }
  const slot = k => {
    if (!months.has(k)) months.set(k, { realized: null, income: null });
    return months.get(k);
  };
  let undated = null;
  for (const m of E) {
    for (const [k, v] of m.monthly) {
      const s = slot(k);
      s.realized = (s.realized ?? 0n) + v;
    }
    if (m.unredeemedMonth !== undefined) {
      if (m.unredeemedMonth === null) undated = (undated ?? 0n) + m.unredeemed;
      else {
        const s = slot(m.unredeemedMonth);
        s.realized = (s.realized ?? 0n) + m.unredeemed;
      }
    }
  }
  for (const e of st.incomeEvents) {
    const s = slot(new Date(e.ts * 1000).toISOString().slice(0, 7));
    s.income = (s.income ?? 0n) + e.U;
  }
  const monthly = [...months.keys()].sort().map(k => ({ month: k, realized_pnl_micro: months.get(k).realized, income_micro: months.get(k).income }));

  // Concentration over K
  const positives = K.map(m => m.net).filter(v => v > 0n).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  const topK = k => (K.length === 0 ? null : positives.slice(0, k).reduce((a, b) => a + b, 0n));
  const share = v => (v === null || gw === null || gw === 0n ? null : ratio(v, gw));
  let sumC = 0n, sumC2 = 0n;
  for (const m of K) { sumC += m.gross_cost; sumC2 += m.gross_cost * m.gross_cost; }
  const concentration = {};
  for (const k of [1, 5, 10, 20]) {
    const v = topK(k);
    concentration[`top${k}_pnl_micro`] = v;
    concentration[`top${k}_share`] = share(v);
  }
  concentration.hhi_cost = sumC === 0n ? null : ratio(sumC2, sumC * sumC);

  // Income and funding (§5.3)
  const incomeLines = {};
  for (const [type, a] of [...st.incomeLines].sort(([a], [b]) => (a < b ? -1 : 1))) incomeLines[type] = { micro: a.value, n: a.n, n_null: a.nNull };
  const f = st.funding;
  const funding = {
    deposits_micro: f.deposits.value, withdrawals_micro: f.withdrawals.value,
    tips_in_micro: f.tipsIn.value, tips_out_micro: f.tipsOut.value,
    net_micro: f.net.value, n: f.net.n, n_null: f.nNull,
  };

  // Grade cap (§7) and wallet flags
  const walletFlags = new Set();
  if (st.nUnmapped > 0) walletFlags.add("unmapped_activity");
  if (st.nUnattributed > 0) walletFlags.add("unattributed");
  if (nRowsWithoutWallet > 0) walletFlags.add("rows_without_wallet");
  const reasons = [];
  if (excluded.length > 0) reasons.push("ineligible_markets");
  if (st.nUnmapped > 0) reasons.push("unmapped_activity");
  if (st.nUnattributed > 0) reasons.push("unattributed_rows");
  if (nRowsWithoutWallet > 0) reasons.push("rows_without_wallet");
  const cReasons = reasons.length;
  for (const fl of B_FLAGS) if (finished.some(m => m.flags.has(fl))) reasons.push(fl);
  if (st.incomeAll.nNull > 0) reasons.push("income_cash_unknown");
  if (f.nNull > 0) reasons.push("funding_cash_unknown");
  const gradeCap = cReasons > 0 ? "C" : reasons.length > 0 ? "B" : null;

  return {
    n_markets: finished.length,
    n_eligible: E.length,
    n_excluded: excluded.length,
    excluded_cash_known_micro: aggOf(excluded, m => m.cash_known).value,
    excluded_cash_n_null: excluded.filter(m => m.n_null_cash > 0).length,
    realized_cash_pnl_micro: realizedCash,
    unredeemed_pnl_micro: unredeemed,
    realized_pnl_micro: realized,
    unrealized_pnl_micro: unrealAgg.value,
    unrealized_n: unrealAgg.n,
    unrealized_n_null: unrealAgg.nNull,
    unrealized_stale_micro: staleAgg.value,
    unrealized_n_stale: staleAgg.n,
    unvalued_cost_micro: aggOf(unvaluedSet, m => m.cost_open).value,
    trading_pnl_micro: trading,
    income_micro: income,
    income_n: st.incomeAll.n,
    income_n_null: st.incomeAll.nNull,
    net_pnl_micro: net,
    // Also false when a row belongs to no market of the totals: unmapped, unattributed or without a wallet.
    net_pnl_complete: excluded.length === 0 && unrealAgg.nNull === 0 && st.incomeAll.nNull === 0
      && st.nUnmapped === 0 && st.nUnattributed === 0 && nRowsWithoutWallet === 0,
    fees_estimated_micro: st.fees.value,
    fees_n: st.fees.n,
    fees_n_null: st.fees.nNull,
    price_truncated_n: finished.filter(m => m.flags.has("price_truncated")).length,
    income: incomeLines,
    funding,
    unmapped_types: { ...st.unmappedTypes },
    unmapped_cash_abs_micro: st.unmappedCashAbs.value,
    unmapped_cash_n_null: st.unmappedCashAbs.nNull,
    unattributed_cash_micro: st.unattributed.value,
    n_unattributed: st.nUnattributed,
    n_rows_without_wallet: nRowsWithoutWallet,
    flags: walletFlags,
    win_rate: {
      wins, losses, breakeven,
      n_excluded: excluded.length,
      n_open: E.filter(m => m.status === "open").length,
      n_payout_unknown: E.filter(m => m.status === "payout_unknown").length,
      rate: w.rate, wilson_low: w.low, wilson_high: w.high,
    },
    profit_factor: pf,
    roi,
    settlement_breakdown: breakdown,
    monthly,
    monthly_undated_pnl_micro: undated,
    concentration,
    grade_cap: gradeCap,
    grade_reasons: reasons,
  };
}

export { Agg };
