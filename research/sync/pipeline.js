// resolve -> activity backfill/incremental -> market metadata -> settlements ->
// positions and user-stats snapshots -> engine -> completeness, as one sync_runs row.
import { createDataApi } from "../sources/data-api.js";
import { createGamma } from "../sources/gamma.js";
import { cashCheckPassed, clearEngineRun, computeAndStore, WITHHELD } from "../engine/store.js";
import { resolveWallet } from "../sources/resolve.js";
import { computeCompleteness } from "./completeness.js";
import { syncMarkets } from "./market-sync.js";
import { finishRun, newRunCounters, startRun } from "./runs.js";
import { syncSettlements } from "./settlement-sync.js";
import { syncPositionsSnapshot, syncUserStatsSnapshot } from "./snapshot-sync.js";
import { syncWalletActivity } from "./wallet-sync.js";

export async function runSync({
  db, http, query, now = () => Math.floor(Date.now() / 1000), signal, hooks, log, onProgress,
  overlapSec, pageLimit, allowShrink, fullWalk, marketTtlSec, dataApi, gamma, expectWallet, computeEngine = computeAndStore,
}) {
  const api = dataApi ?? createDataApi(http);
  const g = gamma ?? createGamma(http);
  const counters = newRunCounters();
  const resolved = await resolveWallet(query, { db, gamma: g, now: now(), counters });
  const wallet = resolved.address;
  // A caller that files its work under one address (the server's job registry)
  // must not have the data land under another: refuse before anything is synced.
  if (expectWallet !== undefined && wallet !== expectWallet) {
    const error = new Error(`${expectWallet} is an owner address; its trading wallet is ${wallet}. Sync that address instead.`);
    error.name = "WalletMismatchError";
    error.tradingWallet = wallet;
    throw error;
  }
  const runId = startRun(db, { wallet, kind: "sync", now: now() });
  const done = { activity: null, markets: null, settlements: null, positions: null, userStats: null, engine: null };
  const progress = phase => p => onProgress?.({ phase, ...p });
  try {
    done.activity = await syncWalletActivity({
      db, api, wallet, runId, counters, signal, hooks, log, now, overlapSec, pageLimit, allowShrink, fullWalk,
      onProgress: progress("activity"),
    });
    done.markets = await syncMarkets({ db, gamma: g, counters, signal, now, ttlSec: marketTtlSec, onProgress: progress("markets") });
    done.settlements = await syncSettlements({ db, api, counters, signal, now, onProgress: progress("settlements") });
    done.positions = await syncPositionsSnapshot({ db, api, wallet, runId, counters, signal, now, onProgress: progress("positions") });
    done.userStats = await syncUserStatsSnapshot({ db, api, wallet, runId, counters, signal, now });
    onProgress?.({ phase: "user_stats", available: done.userStats.available });
    // The engine reads only what this sync stored. If it refuses the data or
    // fails, the synced data is still good: the failure is recorded and the
    // completeness record carries it as a failed identity check.
    let engine;
    try {
      const e = computeEngine(db, wallet, { runId, asOf: now(), now: now(), clock: () => Date.now() });
      engine = { output: e.output };
      const w = e.output.wallet;
      if (!cashCheckPassed(e.output)) {
        const id = e.output.identity ?? {};
        done.engine = { rows: e.rows, ms: e.ms, withheld: WITHHELD, identityHolds: false, nFailed: id.n_failed ?? null, failures: (id.failures ?? []).slice(0, 20).map(f => ({ identity: f.identity, conditionId: f.condition_id })) };
        log?.(`ENGINE DEFECT: cash check failed for ${wallet} in run ${runId} (${id.n_failed ?? "?"} markets). All figures are withheld.`);
      } else done.engine = {
        rows: e.rows, ms: e.ms, markets: w.n_markets, excluded: w.n_excluded, netPnlComplete: w.net_pnl_complete,
        identityHolds: e.output.identity.holds, gradeCap: w.grade_cap,
      };
    } catch (error) {
      engine = { error: `${error.name}: ${error.message}` };
      clearEngineRun(db, wallet);
      done.engine = { error: engine.error.slice(0, 500), withheld: WITHHELD };
      log?.(`ENGINE DEFECT: the engine did not finish for ${wallet} in run ${runId}: ${engine.error.slice(0, 300)}. All figures are withheld.`);
    }
    onProgress?.({ phase: "engine", ...done.engine });
    const completeness = computeCompleteness(db, wallet, { runId, engine, now });
    onProgress?.({ phase: "completeness", grade: completeness.grade, ceiling: completeness.ceiling });
    const rows = Object.values(done.activity).reduce((a, r) => a + r.inserted, 0);
    finishRun(db, runId, {
      status: "ok", counters, rows, now: now(),
      detail: { resolved, ...done, markets: { ...done.markets, missingIds: undefined }, completeness: { grade: completeness.grade, ceiling: completeness.ceiling } },
    });
    return { runId, wallet, resolved, ...done, completeness, counters };
  } catch (error) {
    const partial = done.activity ?? error.partialResults ?? null;
    const rows = partial ? Object.values(partial).reduce((a, r) => a + r.inserted, 0) : 0;
    // The record of an unfinished sync is itself a completeness result (grade D
    // when the activity is incomplete); best effort, it must not mask the error.
    let completeness = null;
    try {
      completeness = computeCompleteness(db, wallet, { runId, now });
    } catch {}
    try {
      finishRun(db, runId, {
        status: "error", counters, rows, error: `${error.name}: ${error.message}`.slice(0, 2000), now: now(),
        detail: { resolved, ...done, activity: partial, completeness: completeness && { grade: completeness.grade, ceiling: completeness.ceiling } },
      });
    } catch {}
    error.runId = runId;
    error.wallet = wallet;
    error.counters = counters;
    throw error;
  }
}
