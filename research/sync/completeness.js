// Completeness record for a wallet (QUANT_METHODOLOGY.md §7), computed from
// stored data only.
//
// Each check names the best grade it still allows when it fails:
//   D  the sync itself is incomplete
//   C  inventory cannot be explained (missing rows, transfers, unmapped types)
//   B  some markets lack metadata, settlement confirmation or Polymarket's totals
// 'info' checks are counted and shown but do not affect the grade ('noted').
// A check that cannot be run yet is 'not_evaluated', never 'pass'. While any
// check is not evaluated the wallet has no letter grade (grade = null), unless a
// D-level check already failed; `ceiling` is the best letter the evaluated checks
// still allow. The balance and cash-flow checks need the Phase 3 ledger.
import { cashCheckPassed, WITHHELD, WITHHELD_SYNC } from "../engine/store.js";
import { STREAMS } from "./wallet-sync.js";

// Types whose ledger effect is not specified yet (QUANT_METHODOLOGY.md §2).
// CONVERSION is here since D-38/D-47: its row does not say which positions were
// converted, so nothing is booked for it and the wallet is capped at C.
export const UNMAPPED_TYPES = Object.freeze(["CONVERSION", "MIGRATION", "DIRECTIONAL_SPLIT", "DIRECTIONAL_MERGE", "THRESHOLD_COMPOSE", "THRESHOLD_DECOMPOSE"]);
const EXAMPLES = 20;
const ORDER = ["A", "B", "C", "D"];
const STATUSES = ["pass", "fail", "not_evaluated", "noted"];

const check = (id, level, status, detail, extra = {}) => ({ id, level, status, detail, ...extra });

// Reasons in the engine's `grade_reasons` that cap a wallet at C (QUANT_METHODOLOGY §7);
// every other reason caps it at B.
const C_REASONS = ["ineligible_markets", "unmapped_activity", "unattributed_rows", "rows_without_wallet"];
const usd = micro => (typeof micro === "number" ? `$${(micro / 1e6).toFixed(2)}` : "n/a");

// The checks that need the engine (§7). `engine` is:
//   undefined / null   the engine has not run for this sync: not_evaluated
//   { error }          it ran and failed: the identity check fails (an engine bug or input it refuses)
//   { output }         its output
// The engine reports; the grade is assigned here (D-24).
function engineChecks(engine, incomplete = false) {
  const na = why => [
    check("inventory_explained", "C", "not_evaluated", `${why}: every share sold or redeemed must have an observed acquisition.`),
    check("balances_match_positions", "C", "not_evaluated", `${why}: ledger balances must equal the sizes in the positions snapshot.`),
    check("engine_data_gaps", "B", "not_evaluated", `${why}: prices, payouts and cash amounts the results depend on.`),
    check("cash_flow_identity", "D", "not_evaluated", `${why}: the cash of the raw rows must equal the cash in the results.`),
    check("reconciliation_total", "A", "not_evaluated", `Comparable-market check. ${why}.`),
  ];
  if (!engine) return na("Needs the engine, which has not run for this sync");
  if (engine.error) {
    const out = na("The engine did not finish");
    out[3] = check("cash_flow_identity", "D", "fail", `${WITHHELD}. The engine did not finish: ${String(engine.error).slice(0, 300)}`);
    return out;
  }
  if (!cashCheckPassed(engine.output)) {
    // D-74: nothing computed by a run whose cash does not tie out is repeated here.
    const out = na(WITHHELD);
    const id = engine.output?.identity ?? {};
    out[3] = check("cash_flow_identity", "D", "fail", `${WITHHELD}. The cash check fails on ${id.n_failed ?? "an unknown number"} of ${id.n_markets_checked ?? "an unknown number of"} markets. This is an engine defect.`, { count: id.n_failed ?? null });
    return out;
  }
  if (incomplete) return na(WITHHELD_SYNC);
  const { wallet: w, identity, reconciliation } = engine.output;
  const reasons = Array.isArray(w.grade_reasons) ? w.grade_reasons : [];
  const cReasons = reasons.filter(r => C_REASONS.includes(r));
  const bReasons = reasons.filter(r => !C_REASONS.includes(r));
  const out = [];

  out.push(cReasons.length
    ? check("inventory_explained", "C", "fail",
      `${w.n_excluded} of ${w.n_markets} markets are left out of totals and rates (${cReasons.join(", ")}).`, { reasons: cReasons, excluded: w.n_excluded, of: w.n_markets })
    : check("inventory_explained", "C", "pass", `All ${w.n_markets} markets are eligible: every disposal is covered by an observed acquisition.`));

  const b = w.balance_check ?? {};
  out.push(b.status === "pass"
    ? check("balances_match_positions", "C", "pass", `${b.n_match} token balances match the positions snapshot; ${b.n_not_comparable} cannot be compared.`,
      { match: b.n_match, notComparable: b.n_not_comparable, worthlessResidual: b.n_worthless_residual })
    : b.status === "fail"
      ? check("balances_match_positions", "C", "fail", `${b.n_mismatch} token balances differ from the positions snapshot.`, { count: b.n_mismatch })
      : check("balances_match_positions", "C", "not_evaluated", "There is no positions snapshot to compare balances with."));

  out.push(bReasons.length
    ? check("engine_data_gaps", "B", "fail", `Some results rest on missing data: ${bReasons.join(", ")}.`, { reasons: bReasons, unvaluedCostMicro: w.unvalued_cost_micro ?? null })
    : check("engine_data_gaps", "B", "pass", "No market lacks a price, a confirmed payout or a cash amount."));

  out.push(check("cash_flow_identity", "D", "pass", `Holds on ${identity.n_markets_checked} markets; ${identity.n_rows} rows = ${identity.n_rows_applied} applied + ${identity.n_rows_unmapped} unmapped.`));

  const t = reconciliation?.totals ?? {};
  const c = t.comparable_market_check ?? { status: "not_evaluated" };
  const n = t.comparable?.n;
  out.push(c.status === "not_evaluated"
    ? check("reconciliation_total", "A", "not_evaluated", "Comparable-market check: no market has a figure on both sides.")
    : check("reconciliation_total", "A", c.status,
      `Comparable-market check: per-market differences add up to ${usd(c.gross_abs_diff_micro)} over ${n} markets (limit ${usd(c.limit_micro)}); the raw difference from Polymarket's total is ${usd(t.total_diff_micro)}.`,
      { grossAbsDiffMicro: c.gross_abs_diff_micro, limitMicro: c.limit_micro, totalDiffMicro: t.total_diff_micro ?? null, markets: n }));
  return out;
}

export function evaluateChecks(db, wallet, { runId = null, engine = null } = {}) {
  const checks = [];
  const one = (sql, ...args) => db.query(sql).get(...args);
  const all = (sql, ...args) => db.query(sql).all(...args);

  // --- D: is the sync complete?
  const states = new Map(all("SELECT stream, status, error, rows FROM sync_state WHERE wallet = ?", wallet).map(s => [s.stream, s]));
  const unfinished = Object.keys(STREAMS).filter(s => states.get(s)?.status !== "complete");
  checks.push(unfinished.length
    ? check("activity_backfilled", "D", "fail", `Activity history is not fully paged for: ${unfinished.join(", ")}.`, { streams: unfinished })
    : check("activity_backfilled", "D", "pass", "Every activity stream is paged to the wallet's first event."));
  const errored = [...states.values()].filter(s => s.error != null).map(s => s.stream);
  checks.push(errored.length
    ? check("activity_sync_clean", "D", "fail", `The last sync of these streams ended in an error: ${errored.join(", ")}.`, { streams: errored })
    : check("activity_sync_clean", "D", "pass", "No activity stream ended its last sync in an error."));
  const positions = one("SELECT id, sync_run_id, rows, completed_at FROM snapshots WHERE wallet = ? AND kind = 'positions' ORDER BY id DESC LIMIT 1", wallet);
  checks.push(!positions
    ? check("positions_snapshot", "D", "fail", "There is no snapshot of Polymarket's positions for this wallet.")
    : runId != null && positions.sync_run_id !== runId
      ? check("positions_snapshot", "D", "fail", "The positions snapshot is from an earlier sync run than the activity.", { snapshotRun: positions.sync_run_id })
      : check("positions_snapshot", "D", "pass", `Positions snapshot of ${positions.rows} rows.`, { count: positions.rows }));

  // --- B: reference data and Polymarket's own totals
  const stats = one("SELECT id, sync_run_id FROM snapshots WHERE wallet = ? AND kind = 'user_stats' ORDER BY id DESC LIMIT 1", wallet);
  checks.push(!stats || (runId != null && stats.sync_run_id !== runId)
    ? check("user_stats_snapshot", "B", "fail", "Polymarket's totals for this wallet are not available from this sync, so totals cannot be reconciled.")
    : check("user_stats_snapshot", "B", "pass", "Polymarket's totals were captured."));

  const noMeta = all(`
    SELECT a.condition_id AS id FROM (SELECT DISTINCT condition_id FROM raw_activity WHERE query_wallet = ? AND condition_id IS NOT NULL) a
    LEFT JOIN markets m ON m.condition_id = a.condition_id
    WHERE m.condition_id IS NULL OR m.metadata_status != 'ok' ORDER BY 1`, wallet).map(r => r.id);
  const conditions = one("SELECT COUNT(DISTINCT condition_id) AS n FROM raw_activity WHERE query_wallet = ? AND condition_id IS NOT NULL", wallet).n;
  checks.push(noMeta.length
    ? check("market_metadata", "B", "fail", `${noMeta.length} of ${conditions} markets have no metadata.`, { count: noMeta.length, of: conditions, examples: noMeta.slice(0, EXAMPLES) })
    : check("market_metadata", "B", "pass", `All ${conditions} markets have metadata.`, { count: 0, of: conditions }));

  const settle = all(`
    SELECT COALESCE(s.status, 'unchecked') AS status, COUNT(*) AS n FROM
      (SELECT DISTINCT condition_id FROM raw_activity WHERE query_wallet = ? AND condition_id IS NOT NULL) a
    JOIN markets m ON m.condition_id = a.condition_id AND m.final = 1
    LEFT JOIN settlements s ON s.condition_id = m.condition_id GROUP BY 1`, wallet);
  const by = Object.fromEntries(settle.map(r => [r.status, r.n]));
  const settled = settle.reduce((a, r) => a + r.n, 0);
  const notAgreed = settled - (by.agree ?? 0);
  checks.push(notAgreed
    ? check("settlements_confirmed", "B", "fail",
      `${notAgreed} of ${settled} settled markets are not confirmed by both sources (${by.conflict ?? 0} in conflict, ${by.unconfirmed ?? 0} unconfirmed, ${by.unchecked ?? 0} not checked).`,
      { count: notAgreed, of: settled, conflict: by.conflict ?? 0, unconfirmed: by.unconfirmed ?? 0, unchecked: by.unchecked ?? 0 })
    : check("settlements_confirmed", "B", "pass", `All ${settled} settled markets are confirmed by both sources.`, { count: 0, of: settled }));

  const unmappedTokens = one(`
    SELECT COUNT(DISTINCT a.token_id) AS n FROM raw_activity a LEFT JOIN outcome_tokens t ON t.token_id = a.token_id
    WHERE a.query_wallet = ? AND a.token_id IS NOT NULL AND t.token_id IS NULL`, wallet).n;
  checks.push(unmappedTokens
    ? check("token_mapping", "B", "fail", `${unmappedTokens} outcome tokens in the activity are not in any known market.`, { count: unmappedTokens })
    : check("token_mapping", "B", "pass", "Every outcome token in the activity maps to a known market."));

  // --- C: can inventory be explained?
  const unmapped = all(`SELECT type, COUNT(*) AS n FROM raw_activity WHERE query_wallet = ? AND type IN (${UNMAPPED_TYPES.map(() => "?").join(",")}) GROUP BY type ORDER BY type`,
    wallet, ...UNMAPPED_TYPES);
  checks.push(unmapped.length
    ? check("activity_types_mapped", "C", "fail", `Rows of types with no ledger mapping yet: ${unmapped.map(r => `${r.type} ${r.n}`).join(", ")}.`, { types: unmapped })
    : check("activity_types_mapped", "C", "pass", "Every activity type present has a specified ledger effect."));
  // With the sync incomplete, or a later one unfinished or failed, no engine figure is repeated.
  const newer = runId != null && all("SELECT status FROM sync_runs WHERE wallet = ? AND id > ? ORDER BY id DESC LIMIT 1", wallet, runId).some(r => r.status !== "ok");
  const incomplete = newer || checks.some(c => c.level === "D" && c.status === "fail");
  checks.push(...engineChecks(engine, incomplete));

  // --- counted, not graded
  const nulls = one(`SELECT SUM(size_micro IS NULL) AS size, SUM(usdc_size_micro IS NULL) AS usdc, SUM(price IS NULL) AS price, COUNT(*) AS n
                     FROM raw_activity WHERE query_wallet = ? AND type = 'TRADE'`, wallet);
  checks.push(check("trade_fields_present", "info", (nulls.size ?? 0) + (nulls.usdc ?? 0) + (nulls.price ?? 0) ? "noted" : "pass",
    `Of ${nulls.n} trades: ${nulls.size ?? 0} without size, ${nulls.usdc ?? 0} without cash amount, ${nulls.price ?? 0} without price.`,
    { trades: nulls.n, nullSize: nulls.size ?? 0, nullUsdcSize: nulls.usdc ?? 0, nullPrice: nulls.price ?? 0 }));
  const proxies = one("SELECT COUNT(DISTINCT proxy_wallet) AS n FROM raw_activity WHERE query_wallet = ?", wallet).n;
  checks.push(check("single_wallet_feed", "info", proxies > 1 ? "noted" : "pass",
    proxies > 1 ? `The feed merges ${proxies} wallets; rows are kept under their own wallet.` : "The feed contains one wallet.", { proxyWallets: proxies }));
  const unresolved = one(`
    SELECT COUNT(*) AS n FROM (SELECT DISTINCT condition_id FROM raw_activity WHERE query_wallet = ? AND condition_id IS NOT NULL) a
    JOIN markets m ON m.condition_id = a.condition_id WHERE m.metadata_status = 'ok' AND m.closed = 1 AND m.final = 0`, wallet).n;
  checks.push(check("closed_markets_settled", "info", unresolved ? "noted" : "pass",
    unresolved ? `${unresolved} closed markets have no payout yet (resolution pending or not a settlement vector).` : "Every closed market has a payout.", { count: unresolved }));
  return checks;
}

// -> { grade, ceiling }
// Fails closed: an unknown level or status is a programming error and throws,
// and with no graded check at all there is neither a letter nor a ceiling.
export function gradeFrom(checks) {
  for (const c of checks) {
    if (c.level !== "info" && !ORDER.includes(c.level)) throw new RangeError(`gradeFrom: unknown level ${JSON.stringify(c.level)} on check ${c.id}.`);
    if (!STATUSES.includes(c.status)) throw new RangeError(`gradeFrom: unknown status ${JSON.stringify(c.status)} on check ${c.id}.`);
  }
  const graded = checks.filter(c => c.level !== "info");
  if (graded.length === 0) return { grade: null, ceiling: null };
  const failed = graded.filter(c => c.status === "fail").map(c => c.level);
  // The worst failed level; a failed A-level check also means the wallet is not A.
  let ceiling = "A";
  for (const level of failed) {
    const allowed = level === "A" ? "B" : level;
    if (ORDER.indexOf(allowed) > ORDER.indexOf(ceiling)) ceiling = allowed;
  }
  if (ceiling === "D") return { grade: "D", ceiling: "D" };
  // A letter needs every graded check to have passed or failed; anything else is pending.
  const pending = graded.some(c => c.status !== "pass" && c.status !== "fail");
  return { grade: pending ? null : ceiling, ceiling };
}

export function computeCompleteness(db, wallet, { runId, engine = null, now = () => Math.floor(Date.now() / 1000) }) {
  const checks = evaluateChecks(db, wallet, { runId, engine });
  const { grade, ceiling } = gradeFrom(checks);
  db.query(`INSERT INTO completeness (wallet, sync_run_id, grade, ceiling, checks_json, computed_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(wallet, sync_run_id) DO UPDATE SET grade = excluded.grade, ceiling = excluded.ceiling,
              checks_json = excluded.checks_json, computed_at = excluded.computed_at`)
    .run(wallet, runId, grade, ceiling, JSON.stringify(checks), now());
  return { grade, ceiling, checks };
}

export function latestCompleteness(db, wallet) {
  const row = db.query("SELECT sync_run_id, grade, ceiling, checks_json, computed_at FROM completeness WHERE wallet = ? ORDER BY sync_run_id DESC LIMIT 1").get(wallet);
  if (!row) return null;
  return { runId: row.sync_run_id, grade: row.grade, ceiling: row.ceiling, computedAt: row.computed_at, checks: JSON.parse(row.checks_json) };
}
