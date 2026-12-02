// sync_runs bookkeeping. Every sync invocation writes one row.

export function newRunCounters() {
  return { requests: 0, retries: 0, rateLimited: 0, serverErrors: 0, networkErrors: 0, deadlineExceeded: 0 };
}

// Signal 0 tests for existence without sending anything. EPERM means the
// process exists but belongs to someone else.
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function ownerPid(detailJson) {
  try {
    return JSON.parse(detailJson)?.pid ?? null;
  } catch {
    return null;
  }
}

export function startRun(db, { wallet = null, kind = "sync", now }) {
  return db.transaction(() => {
    // A run left 'running' is interrupted only if the process that started it is
    // gone. A second sync started while the first is alive must not relabel it.
    // Rows without a recorded pid predate this check and are treated as dead.
    const running = db.query(`SELECT id, detail_json FROM sync_runs WHERE status = 'running' AND kind = $kind AND wallet IS $wallet`).all({ kind, wallet });
    const interrupt = db.query(`UPDATE sync_runs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?),
                                  error = COALESCE(error, 'process ended before the run finished') WHERE id = ?`);
    for (const r of running) if (!processAlive(ownerPid(r.detail_json))) interrupt.run(now, r.id);
    return Number(db.query(`INSERT INTO sync_runs (wallet, kind, started_at, status, detail_json) VALUES (?, ?, ?, 'running', ?)`)
      .run(wallet, kind, now, JSON.stringify({ pid: process.pid })).lastInsertRowid);
  }).immediate();
}

export function finishRun(db, runId, { status, counters, rows = 0, error = null, detail = null, now }) {
  db.query(`UPDATE sync_runs SET finished_at = $now, status = $status, requests = $requests, retries = $retries,
              rate_limited = $rate_limited, rows = $rows, error = $error, detail_json = $detail WHERE id = $id`).run({
    id: runId,
    now,
    status,
    requests: counters?.requests ?? 0,
    retries: counters?.retries ?? 0,
    rate_limited: counters?.rateLimited ?? 0,
    rows,
    error,
    detail: detail == null ? null : JSON.stringify(detail),
  });
}
