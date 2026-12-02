// Snapshots of what Polymarket reports for a wallet: /v2/positions and
// /v2/user-stats. They are reconciliation inputs only; no figure here is ever
// the base of a calculation.
//
// A snapshot is fetched completely into memory and written in one transaction
// together with its `snapshots` row, replacing the wallet's previous snapshot of
// that kind. A kill before the commit leaves the previous snapshot intact.
//
// Positions are walked as three lists (the API has no "all statuses" request):
//   current          status omitted (OPEN, which includes REDEEMABLE), include_archived=true
//   closed           status=CLOSED
//   redeemable_lost  status=REDEEMABLE_LOST
// The lists are sorted by a live value (current value, realized P&L), so on a
// wallet with more than one page of open positions a row can move across a page
// boundary during the walk. Rows are stored as received; keys seen twice are
// counted in the snapshot's detail, never dropped.
import { ProtocolError } from "../sources/data-api.js";
import { SyncError, toMicro } from "./wallet-sync.js";

export const POSITION_LISTS = Object.freeze({
  current: Object.freeze({ include_archived: "true" }),
  closed: Object.freeze({ status: "CLOSED" }),
  redeemable_lost: Object.freeze({ status: "REDEEMABLE_LOST" }),
});
export const DEFAULT_POSITIONS_PAGE_LIMIT = 1000;
// The walk is held in memory; beyond this it stops with an error instead.
export const MAX_POSITION_ROWS = 500_000;

const show = v => JSON.stringify(String(typeof v === "object" ? JSON.stringify(v) : v).replace(/[^\x20-\x7e]/g, "?").slice(0, 40));

// Absent is NULL; present with the wrong type refuses the snapshot (D-19).
function normalizePosition(r, i, list) {
  const where = `Position row ${i} of the ${list} list`;
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new ProtocolError(`${where} is not an object.`);
  const text = field => {
    const v = r[field];
    if (v == null || v === "") return null;
    if (typeof v !== "string") throw new ProtocolError(`${where} has a ${field} that is not text (${show(v)}). Nothing from this snapshot was stored.`);
    return v;
  };
  const micro = field => {
    const m = toMicro(r[field]);
    if (m.malformed) throw new ProtocolError(`${where} has a malformed ${field} (${show(r[field])}). Nothing from this snapshot was stored.`);
    if (m.micro != null && !m.exact) inexact++; // rounded to a micro-unit: counted, as activity rows are
    return m.micro;
  };
  let inexact = 0;
  if (r.redeemable != null && typeof r.redeemable !== "boolean") {
    throw new ProtocolError(`${where} has a redeemable flag that is not a boolean (${show(r.redeemable)}). Nothing from this snapshot was stored.`);
  }
  const row = {
    proxy_wallet: text("proxy_wallet")?.toLowerCase() ?? null,
    token_id: text("token_id"),
    condition_id: text("condition_id")?.toLowerCase() ?? null,
    status: text("status"),
    redeemable: r.redeemable == null ? null : r.redeemable ? 1 : 0,
    current_size_micro: micro("current_size"),
    total_size_micro: micro("total_size"),
    realized_pnl_micro: micro("realized_pnl"),
    payload_json: JSON.stringify(r),
  };
  return { row, inexact };
}

async function walkList({ api, wallet, list, pageLimit, counters, signal, onProgress, budget }) {
  const rows = [];
  const seenCursors = new Set();
  let cursor = null;
  let pages = 0;
  do {
    const page = await api.positionsPage({ user: wallet, filters: { ...POSITION_LISTS[list], limit: pageLimit }, cursor, counters, signal });
    pages++;
    if (page.nextCursor !== null) {
      if (seenCursors.has(page.nextCursor)) throw new ProtocolError(`positions ${list}: the API returned a cursor it had already issued; stopping instead of looping.`);
      if (page.rows.length === 0) throw new ProtocolError(`positions ${list}: an empty page that claims more data; stopping instead of looping.`);
      seenCursors.add(page.nextCursor);
    }
    for (const r of page.rows) {
      const n = normalizePosition(r, rows.length, list);
      rows.push(n.row);
      budget.inexact += n.inexact;
    }
    budget.rows += page.rows.length;
    if (budget.rows > MAX_POSITION_ROWS) {
      throw new SyncError(`positions: more than ${MAX_POSITION_ROWS} rows; the snapshot is held in memory and was stopped. Nothing was stored.`);
    }
    cursor = page.nextCursor;
    onProgress?.({ list, page: pages, rows: rows.length });
  } while (cursor);
  return { rows, pages };
}

function replaceSnapshot(db, { wallet, kind, runId, startedAt, completedAt, rows, detail, write }) {
  return db.transaction(() => {
    db.query("DELETE FROM snapshots WHERE wallet = ? AND kind = ?").run(wallet, kind);
    const id = Number(db.query(`INSERT INTO snapshots (wallet, kind, sync_run_id, started_at, completed_at, rows, detail_json)
                                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(wallet, kind, runId, startedAt, completedAt, rows, JSON.stringify(detail)).lastInsertRowid);
    write(id);
    return id;
  }).immediate();
}

export async function syncPositionsSnapshot({
  db, api, wallet, runId, counters, signal, onProgress,
  now = () => Math.floor(Date.now() / 1000), pageLimit = DEFAULT_POSITIONS_PAGE_LIMIT,
}) {
  const startedAt = now();
  const budget = { rows: 0, inexact: 0 };
  const lists = {};
  for (const list of Object.keys(POSITION_LISTS)) {
    lists[list] = await walkList({ api, wallet, list, pageLimit, counters, signal, onProgress, budget });
  }
  // The same (proxy wallet, token) appearing twice is reported, not removed.
  const seen = new Map();
  let duplicateKeys = 0;
  for (const [list, { rows }] of Object.entries(lists)) {
    for (const r of rows) {
      const key = `${r.proxy_wallet}:${r.token_id}`;
      if (seen.has(key)) duplicateKeys++;
      else seen.set(key, list);
    }
  }
  const detail = {
    lists: Object.fromEntries(Object.entries(lists).map(([list, l]) => [list, { rows: l.rows.length, pages: l.pages }])),
    duplicateKeys,
    inexactValues: budget.inexact, // amounts with more than 6 decimals, rounded when stored (the payload keeps the original)
  };
  const total = budget.rows;
  const snapshotId = replaceSnapshot(db, {
    wallet, kind: "positions", runId, startedAt, completedAt: now(), rows: total, detail,
    write: id => {
      const insert = db.query(`
        INSERT INTO raw_positions (snapshot_id, list, seq, proxy_wallet, token_id, condition_id, status, redeemable,
          current_size_micro, total_size_micro, realized_pnl_micro, payload_json)
        VALUES ($snapshot_id, $list, $seq, $proxy_wallet, $token_id, $condition_id, $status, $redeemable,
          $current_size_micro, $total_size_micro, $realized_pnl_micro, $payload_json)`);
      for (const [list, { rows }] of Object.entries(lists)) rows.forEach((r, seq) => insert.run({ ...r, snapshot_id: id, list, seq }));
    },
  });
  return { snapshotId, rows: total, ...detail };
}

export async function syncUserStatsSnapshot({ db, api, wallet, runId, counters, signal, now = () => Math.floor(Date.now() / 1000) }) {
  const startedAt = now();
  const data = await api.userStats({ user: wallet, counters, signal });
  // No stats for this wallet is a fact worth recording, not an error: the
  // previous snapshot is removed so nothing stale is compared later.
  if (data === null) {
    db.query("DELETE FROM snapshots WHERE wallet = ? AND kind = 'user_stats'").run(wallet);
    return { snapshotId: null, available: false };
  }
  const snapshotId = replaceSnapshot(db, {
    wallet, kind: "user_stats", runId, startedAt, completedAt: now(), rows: 1, detail: {},
    write: id => db.query("INSERT INTO raw_user_stats (snapshot_id, payload_json) VALUES (?, ?)").run(id, JSON.stringify(data)),
  });
  return { snapshotId, available: true };
}
