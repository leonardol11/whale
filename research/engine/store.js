// Runs the engine for a wallet from the database and stores the output
// (engine_runs, migration 004). The engine itself is pure; this is the only
// engine file that writes, and it writes one row.
import { runEngine } from "./engine.js";
import { loadEngineInput } from "./loader.js";
import { ENGINE_VERSION } from "./version.js";

// Shown instead of any figure when the engine's own cash check did not pass
// (D-74). It always means a defect in our code.
export const WITHHELD = "Withheld: internal check failed";
// Shown instead of any figure when the wallet's latest sync is not complete.
export const WITHHELD_SYNC = "Withheld: sync incomplete";
// Strict: anything but a true result, a missing one included, counts as failed.
export const cashCheckPassed = output => output?.identity?.holds === true;

// True unless the latest sync run ended ok and the latest completeness record is
// not grade D: a wallet being synced, or whose sync failed or is incomplete, shows
// no figures, earlier ones included (QUANT_METHODOLOGY section 7, grade D).
export function syncIncomplete(db, wallet) {
  const run = db.query("SELECT status FROM sync_runs WHERE wallet = ? ORDER BY id DESC LIMIT 1").get(wallet);
  if (run?.status !== "ok") return true;
  return db.query("SELECT grade FROM completeness WHERE wallet = ? ORDER BY sync_run_id DESC LIMIT 1").get(wallet)?.grade === "D";
}

// Removes the stored output, so that figures of an earlier run are never served
// after a run that did not finish.
export function clearEngineRun(db, wallet) {
  db.query("DELETE FROM engine_runs WHERE wallet = ?").run(wallet);
}

// An amount beyond ±(2^53 - 1) leaves the engine as a BigInt so that no digit is
// lost; in JSON it is written as a decimal string under the same key.
const bigAsText = (key, value) => (typeof value === "bigint" ? value.toString() : value);

// `asOf` (unix seconds) is used only for price staleness. `clock` measures the
// elapsed time and is injected so that this module reads no clock itself.
// -> { output, rows, ms }
export function computeAndStore(db, wallet, { runId = null, asOf, now, clock = () => 0 }) {
  const started = clock();
  const input = loadEngineInput(db, wallet, { asOf });
  const output = runEngine(input);
  const ms = Math.round(clock() - started);
  db.query(`
    INSERT INTO engine_runs (wallet, sync_run_id, engine_version, as_of, rows, ms, result_json, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(wallet) DO UPDATE SET sync_run_id = excluded.sync_run_id, engine_version = excluded.engine_version, as_of = excluded.as_of,
      rows = excluded.rows, ms = excluded.ms, result_json = excluded.result_json, computed_at = excluded.computed_at`)
    .run(wallet, runId, ENGINE_VERSION, asOf, input.activity.length, ms, JSON.stringify(output, bigAsText), now);
  return { output, rows: input.activity.length, ms };
}

// -> { syncRunId, engineVersion, asOf, rows, ms, computedAt, current, withheld, output } or null.
// When the cash check did not pass, or the sync is incomplete, withheld is the message to show and output is
// null: no reader gets a figure. The stored row keeps the full output for debugging.
// `current` is false when the stored output was produced by another engine version.
export function latestEngineRun(db, wallet) {
  const r = db.query("SELECT * FROM engine_runs WHERE wallet = ?").get(wallet);
  if (!r) return null;
  const output = JSON.parse(r.result_json);
  const withheld = !cashCheckPassed(output) ? WITHHELD : syncIncomplete(db, wallet) ? WITHHELD_SYNC : null;
  return {
    syncRunId: r.sync_run_id, engineVersion: r.engine_version, asOf: r.as_of, rows: r.rows, ms: r.ms, computedAt: r.computed_at,
    current: r.engine_version === ENGINE_VERSION, withheld, output: withheld ? null : output,
  };
}
