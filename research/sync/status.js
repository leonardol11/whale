// A read-only summary of what is stored for a wallet: used by the CLI and by
// the server's status route. Plain JSON; names and error text are untrusted API
// text and must be escaped or sanitised by whoever displays them.
import { latestCompleteness } from "./completeness.js";

export function walletStatus(db, wallet) {
  const w = db.query("SELECT address, name, pseudonym, resolved_via, fetched_at FROM wallets WHERE address = ?").get(wallet);
  if (!w) return { wallet, known: false };

  const streams = db.query(`SELECT stream, status, rows, last_ts, oldest_ts, backfill_done_at, last_incremental_at, last_full_walk_at,
                              cursor IS NOT NULL AS resumable, error FROM sync_state WHERE wallet = ? ORDER BY stream`).all(wallet)
    .map(s => ({
      stream: s.stream, status: s.status, rows: s.rows, lastTs: s.last_ts, oldestTs: s.oldest_ts, backfillDoneAt: s.backfill_done_at,
      lastIncrementalAt: s.last_incremental_at, lastFullWalkAt: s.last_full_walk_at, resumable: Boolean(s.resumable), error: s.error,
    }));

  const run = db.query(`SELECT id, status, started_at, finished_at, rows, requests, retries, rate_limited, error
                        FROM sync_runs WHERE wallet = ? AND kind = 'sync' ORDER BY id DESC LIMIT 1`).get(wallet);

  const snapshots = {};
  for (const s of db.query(`SELECT kind, sync_run_id, completed_at, rows, detail_json FROM snapshots WHERE wallet = ? ORDER BY id`).all(wallet)) {
    let detail = null;
    try {
      detail = JSON.parse(s.detail_json);
    } catch {}
    snapshots[s.kind] = { runId: s.sync_run_id, completedAt: s.completed_at, rows: s.rows, detail };
  }

  const markets = db.query(`
    SELECT COUNT(*) AS conditions, SUM(m.metadata_status = 'ok') AS ok, SUM(m.metadata_status = 'missing') AS missing,
           SUM(m.final) AS final, SUM(m.condition_id IS NULL) AS unfetched
    FROM (SELECT DISTINCT condition_id FROM raw_activity WHERE query_wallet = ? AND condition_id IS NOT NULL) a
    LEFT JOIN markets m ON m.condition_id = a.condition_id`).get(wallet);

  const settlements = { agree: 0, unconfirmed: 0, conflict: 0 };
  for (const r of db.query(`
    SELECT s.status, COUNT(*) AS n FROM (SELECT DISTINCT condition_id FROM raw_activity WHERE query_wallet = ? AND condition_id IS NOT NULL) a
    JOIN settlements s ON s.condition_id = a.condition_id GROUP BY s.status`).all(wallet)) settlements[r.status] = r.n;

  return {
    wallet,
    known: true,
    profile: { name: w.name, pseudonym: w.pseudonym, resolvedVia: w.resolved_via, fetchedAt: w.fetched_at },
    streams,
    lastRun: run ? {
      id: run.id, status: run.status, startedAt: run.started_at, finishedAt: run.finished_at, rows: run.rows,
      requests: run.requests, retries: run.retries, rateLimited: run.rate_limited, error: run.error,
    } : null,
    snapshots,
    markets: {
      conditions: markets.conditions, ok: markets.ok ?? 0, missing: markets.missing ?? 0, final: markets.final ?? 0, unfetched: markets.unfetched ?? 0,
    },
    settlements,
    completeness: latestCompleteness(db, wallet),
  };
}
