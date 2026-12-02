// Reconciliation against what Polymarket reports (QUANT_METHODOLOGY §6.2 per
// market against /v2/positions, §6.3 totals against /v2/user-stats; D-44, D-49,
// D-50). Polymarket's figures are only compared, never used as an input.
// Nothing here changes an engine number and no tolerance hides a difference.
//
// The six-term split of the total difference lives in `splitTotals` alone, so
// that a change to its definition touches one function.
import { Agg } from "./aggregate.js";
import { babs, floorDiv, ratio, toMicro } from "./decimal.js";

export const CENT = 10_000n;
export const DOLLAR = 1_000_000n;

// Usable Polymarket figure of each snapshot token (§6.3): one figure when every
// row of the token carries the same non-null realized_pnl_micro; otherwise the
// token is conflicting. -> { byCondition: Map cid -> {usable: BigInt[], conflicting: boolean}, conflicting: [...] , allUsable: BigInt[] }
export function usableFigures(snapshot, ref) {
  const tokens = new Map();
  (snapshot?.rows ?? []).forEach((r, i) => {
    const key = r.token_id ?? `#row${i}`;
    let e = tokens.get(key);
    if (!e) {
      e = { token_id: r.token_id ?? null, condition_id: r.condition_id ?? (r.token_id != null ? ref.tokens.get(r.token_id)?.condition_id ?? null : null), values: [] };
      tokens.set(key, e);
    }
    e.values.push(r.realized_pnl_micro === null || r.realized_pnl_micro === undefined ? null : BigInt(r.realized_pnl_micro));
  });
  const byCondition = new Map();
  const conflicting = [];
  const allUsable = [];
  for (const e of tokens.values()) {
    if (!byCondition.has(e.condition_id)) byCondition.set(e.condition_id, { usable: [], conflicting: false });
    const c = byCondition.get(e.condition_id);
    const first = e.values[0];
    const ok = e.values.every(v => v !== null && v === first);
    if (ok) {
      c.usable.push(first);
      allUsable.push(first);
    } else {
      c.conflicting = true;
      const distinct = [];
      for (const v of e.values) if (!distinct.some(d => d === v)) distinct.push(v);
      conflicting.push({ token_id: e.token_id, condition_id: e.condition_id, values: distinct });
    }
  }
  conflicting.sort((a, b) => cmp(a.condition_id, b.condition_id) || cmp(a.token_id, b.token_id));
  return { byCondition, conflicting, allUsable };
}

function cmp(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

const sumOrNull = list => (list.length === 0 ? null : list.reduce((a, b) => a + b, 0n));

function polymarketFigure(userStats, field, counter) {
  const v = userStats?.all_time_pnl?.[field];
  if (v === null || v === undefined) return null;
  const c = toMicro(v, "half_up");
  if (c === null) return null;
  if (!c.exact) counter.inexact++;
  return c.micro;
}

// §6.2 -> per_market output (BigInt amounts)
export function perMarket({ finished, snapshot, figures }) {
  const res = { status: snapshot ? "evaluated" : "not_evaluated", n_compared: 0, n_within_cent: 0, n_within_dollar: 0, others: [] };
  if (!snapshot) return res;
  const engine = new Map(finished.filter(m => !m.fromSnapshotOnly).map(m => [m.condition_id, m]));
  const cids = new Set([...engine.keys(), ...[...figures.byCondition.keys()].filter(c => c !== null)]);
  for (const cid of [...cids].sort(cmp)) {
    const m = engine.get(cid) ?? null;
    const f = figures.byCondition.get(cid) ?? null;
    const rowsM = f && !f.conflicting ? sumOrNull(f.usable) : null;
    const r = m && m.eligible ? m.realized + m.unredeemed : null;
    const entry = cause => res.others.push({ condition_id: cid, engine_micro: r, polymarket_micro: rowsM, diff_micro: null, cause });
    if (!m) { if (f) entry("no_engine_market"); continue; }
    if (!m.eligible) { entry("engine_pnl_null"); continue; }
    if (!f) { entry("no_positions_row"); continue; }
    if (f.conflicting) { entry("not_comparable"); continue; }
    res.n_compared++;
    const diff = r - rowsM;
    if (babs(diff) <= CENT) res.n_within_cent++;
    if (babs(diff) <= DOLLAR) { res.n_within_dollar++; continue; }
    const cause = m.status === "open" && m.heldAtEnd ? "open_position" : m.flags.has("unredeemed") ? "unredeemed" : "unexplained";
    res.others.push({ condition_id: cid, engine_micro: r, polymarket_micro: rowsM, diff_micro: diff, cause });
  }
  return res;
}

// §6.3 the six-term split of total_diff = E - P and the comparable-market check.
export function splitTotals({ E, P, snapshot, userStats, finished, figures, ref, combo }) {
  const eligible = finished.filter(m => m.eligible && !m.fromSnapshotOnly);
  const r = m => m.realized + m.unredeemed;
  const rowsOf = cid => figures.byCondition.get(cid) ?? null;
  const B = [], C = [], Nmeta = [], Nnometa = [];
  for (const m of eligible) {
    const f = rowsOf(m.condition_id);
    if (!f) (ref.metadataMissing(m.condition_id) ? Nnometa : Nmeta).push(m);
    else if (f.conflicting) C.push(m);
    else B.push(m);
  }
  const names = ms => ms.map(m => m.condition_id).sort(cmp);
  const totalDiff = E === null || P === null ? null : E - P;
  const unvalued = eligible.filter(m => m.open_value === null);

  const comp = { eng: new Agg(), pm: new Agg(), diff: new Agg(), gAbs: new Agg(), gPm: new Agg(), cost: new Agg(), beyondCent: 0, beyondDollar: 0 };
  for (const m of B) {
    const rm = sumOrNull(rowsOf(m.condition_id).usable);
    const d = r(m) - rm;
    comp.cost.add(m.gross_cost);
    comp.eng.add(r(m)); comp.pm.add(rm); comp.diff.add(d); comp.gAbs.add(babs(d)); comp.gPm.add(babs(rm));
    if (babs(d) > CENT) comp.beyondCent++;
    if (babs(d) > DOLLAR) comp.beyondDollar++;
  }
  const ncE = new Agg(), ncPm = new Agg();
  for (const m of C) {
    ncE.add(r(m));
    for (const v of rowsOf(m.condition_id).usable) ncPm.add(v);
  }
  const inBC = new Set([...B, ...C].map(m => m.condition_id));
  const pmOnly = new Agg();
  const pmOnlyMarkets = [];
  for (const [cid, f] of figures.byCondition) {
    if (inBC.has(cid) || f.usable.length === 0) continue;
    for (const v of f.usable) pmOnly.add(v);
    if (cid !== null) pmOnlyMarkets.push(cid);
  }
  const pRows = snapshot ? sumOrNull(figures.allUsable) : null;
  const unlisted = P === null || !snapshot ? null : P - (pRows ?? 0n);

  // The check needs only the positions snapshot (§6.3); without user-stats the
  // P-based fields are null and every other term is still computed.
  const evaluable = Boolean(snapshot) && B.length > 0;
  const gAbs = comp.gAbs.value;
  const gPm = comp.gPm.value;
  // Without a positions snapshot nothing is known about what Polymarket lists,
  // so no market may be filed as "engine has a result, Polymarket lists no
  // position": every snapshot-dependent term is null, not a count of zero.
  if (!snapshot) {
    const none = extra => ({ n: null, ...extra, markets: [] });
    return {
      status: "not_evaluated",
      engine_realized_micro: E,
      polymarket_realized_micro: P,
      total_diff_micro: totalDiff,
      total_diff_ratio: totalDiff === null || P === null || P === 0n ? null : ratio(totalDiff, babs(P)),
      comparable: {
        n: null, engine_micro: null, polymarket_micro: null, diff_micro: null, gross_abs_diff_micro: null, gross_abs_polymarket_micro: null,
        n_beyond_cent: null, n_beyond_dollar: null, gross_cost_micro: null, gross_abs_diff_share_of_cost: null,
      },
      engine_only: none({ engine_micro: null }),
      engine_only_no_metadata: none({ engine_micro: null }),
      not_comparable: none({ engine_micro: null, polymarket_micro: null }),
      conflicting_tokens: [],
      polymarket_only: none({ polymarket_micro: null }),
      polymarket_rows_micro: null,
      polymarket_unlisted_micro: null,
      polymarket_combo_micro: combo,
      unvalued: { n: unvalued.length, cost_micro: unvalued.reduce((a, m) => a.add(m.cost_open), new Agg()).value, markets: names(unvalued) },
      comparable_market_check: { status: "not_evaluated", gross_abs_diff_micro: null, limit_micro: null },
    };
  }
  return {
    status: "evaluated",
    engine_realized_micro: E,
    polymarket_realized_micro: P,
    total_diff_micro: totalDiff,
    total_diff_ratio: totalDiff === null || P === null || P === 0n ? null : ratio(totalDiff, babs(P)),
    comparable: {
      n: B.length, engine_micro: comp.eng.value, polymarket_micro: comp.pm.value, diff_micro: comp.diff.value,
      gross_abs_diff_micro: gAbs, gross_abs_polymarket_micro: gPm,
      n_beyond_cent: comp.beyondCent, n_beyond_dollar: comp.beyondDollar,
      // Reported, not the test (§6.3, D-54): the gross difference as a share
      // of the gross cost of the markets of B.
      gross_cost_micro: comp.cost.value,
      gross_abs_diff_share_of_cost: gAbs === null ? null : ratio(gAbs, comp.cost.value),
    },
    engine_only: { n: Nmeta.length, engine_micro: Nmeta.reduce((a, m) => a.add(r(m)), new Agg()).value, markets: names(Nmeta) },
    engine_only_no_metadata: { n: Nnometa.length, engine_micro: Nnometa.reduce((a, m) => a.add(r(m)), new Agg()).value, markets: names(Nnometa) },
    not_comparable: { n: C.length, engine_micro: ncE.value, polymarket_micro: ncPm.value, markets: names(C) },
    conflicting_tokens: figures.conflicting.map(t => ({ token_id: t.token_id, condition_id: t.condition_id, values_micro: t.values })),
    polymarket_only: { n: pmOnlyMarkets.length, polymarket_micro: pmOnly.value, markets: pmOnlyMarkets.sort(cmp) },
    polymarket_rows_micro: pRows,
    polymarket_unlisted_micro: unlisted,
    polymarket_combo_micro: combo,
    unvalued: { n: unvalued.length, cost_micro: unvalued.reduce((a, m) => a.add(m.cost_open), new Agg()).value, markets: names(unvalued) },
    comparable_market_check: evaluable
      ? { status: gAbs * 100n <= gPm ? "pass" : "fail", gross_abs_diff_micro: gAbs, limit_micro: floorDiv(gPm, 100n) }
      : { status: "not_evaluated", gross_abs_diff_micro: gAbs, limit_micro: gPm === null ? null : floorDiv(gPm, 100n) },
  };
}

// The other lines of the §6.3 table: engine value, Polymarket value, difference.
function lines(wallet, userStats, counter) {
  const pm = f => polymarketFigure(userStats, f, counter);
  const neg = v => (v === null ? null : -v);
  const inc = t => (wallet.income[t] ? wallet.income[t].micro : null);
  const realizedPlusIncome = wallet.realized_pnl_micro === null || wallet.income_micro === null ? null : wallet.realized_pnl_micro + wallet.income_micro;
  const defs = [
    ["fees", wallet.fees_estimated_micro, neg(pm("fees_paid"))],
    ["maker_rebate", inc("MAKER_REBATE"), pm("maker_rebate")],
    ["taker_rebate", inc("TAKER_REBATE"), pm("taker_rebate")],
    ["reward_income", inc("REWARD"), pm("reward_income")],
    ["yield_income", inc("YIELD"), pm("yield_income")],
    ["referral_income", inc("REFERRAL_REWARD"), pm("referral_income")],
    ["economic_pnl", realizedPlusIncome, pm("economic_pnl")],
  ];
  return defs.map(([name, e, p]) => ({ name, engine_micro: e, polymarket_micro: p, diff_micro: e === null || p === null ? null : e - p }));
}

// wallet: metrics with BigInt amounts. -> reconciliation output (BigInt amounts)
export function reconcile({ finished, wallet, snapshot, userStats, ref }) {
  const counter = { inexact: 0 };
  const figures = usableFigures(snapshot, ref);
  const P = polymarketFigure(userStats, "realized_pnl", counter);
  const combo = polymarketFigure(userStats, "realized_combo_pnl", counter);
  const per = perMarket({ finished, snapshot, figures });
  const totals = splitTotals({ E: wallet.realized_pnl_micro, P, snapshot, userStats, finished, figures, ref, combo });
  return { per_market: per, totals, lines: userStats ? lines(wallet, userStats, counter) : [], inexact_values: counter.inexact };
}
