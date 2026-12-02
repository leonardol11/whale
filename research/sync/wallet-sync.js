// Activity backfill and incremental sync for one wallet.
//
// Streams (each with its own cursor and state):
//   activity      /v2/activity with `type` omitted and exclude_deposits_withdrawals=false:
//                 every type except TIP, including any type Polymarket adds later, so an
//                 unmapped type reaches us and stops the sync instead of being filtered out.
//   activity_tip  the same with type=TIP, because TIP is opt-in and only returned when named.
//
// Backfill: start=1, ascending, by cursor. Each page is stored in ONE transaction
// together with the cursor checkpoint, so a kill loses at most the in-flight page.
// Rejected cursor: delete rows with ts >= last committed ts, refetch from start=that ts
// (`start` is inclusive, verified 2026-11-30).
// Incremental: refetch [last_ts - overlap, now] fully and replace that window in one
// transaction. Rows are never deduplicated by key: identical rows are real and are kept
// with a dup_ordinal.
import { isCursorRejection, ProtocolError } from "../sources/data-api.js";

export const KNOWN_ACTIVITY_TYPES = Object.freeze([
  "TRADE", "SPLIT", "MERGE", "REDEEM", "CONVERSION", "MIGRATION", "REWARD", "YIELD",
  "MAKER_REBATE", "TAKER_REBATE", "REFERRAL_REWARD", "DEPOSIT", "WITHDRAWAL",
  "DIRECTIONAL_SPLIT", "DIRECTIONAL_MERGE", "THRESHOLD_COMPOSE", "THRESHOLD_DECOMPOSE", "TIP",
]);

export const STREAMS = Object.freeze({
  activity: Object.freeze({
    filters: Object.freeze({ exclude_deposits_withdrawals: "false", sort_direction: "ASC" }),
    allowed: Object.freeze(KNOWN_ACTIVITY_TYPES.filter(t => t !== "TIP")),
  }),
  activity_tip: Object.freeze({
    filters: Object.freeze({ type: "TIP", exclude_deposits_withdrawals: "false", sort_direction: "ASC" }),
    allowed: Object.freeze(["TIP"]),
  }),
});

export const DEFAULT_OVERLAP_SEC = 3600;
export const DEFAULT_PAGE_LIMIT = 1000;
const MAX_CURSOR_FALLBACKS = 3;
const MAX_EMPTY_PAGES = 3;
// The overlap window cannot see a row that appears later with an older timestamp.
// A full re-walk (window = whole history) can. It runs on every sync while the
// stream is small enough to be cheap, and otherwise once per interval; above the
// auto limit it runs only on request, because the window is held in memory.
export const FULL_WALK_MAX_ROWS = 5000;
export const FULL_WALK_EVERY_SEC = 7 * 24 * 3600;
export const FULL_WALK_AUTO_MAX_ROWS = 200_000;

export class UnknownActivityTypeError extends Error {
  constructor(type, stream) {
    super(`Unknown activity type ${JSON.stringify(String(type).slice(0, 60))} in stream "${stream}". Nothing from this page was stored. ` +
      `Add the type to KNOWN_ACTIVITY_TYPES (and map it in the ledger) before syncing again.`);
    this.name = "UnknownActivityTypeError";
    this.type = type;
  }
}

export class SyncError extends Error {
  constructor(message, { resumable = true } = {}) {
    super(message);
    this.name = "SyncError";
    this.resumable = resumable;
  }
}

// ---------------------------------------------------------------- row handling

const nonEmpty = v => (typeof v === "string" && v !== "" ? v : null);

// Exact decimal -> integer micro-units. Numbers are converted through their shortest
// string form; more than 6 decimals rounds half away from zero and is reported as inexact.
//
// Missing (null, undefined, "") gives { micro: null, exact: true }. A value that is
// present but is not a decimal number, or does not fit, gives the same with
// `malformed: true`, so callers can tell "absent" from "garbage".
const EXPONENT_FORM = /^([+-]?)(\d*)(?:\.(\d*))?e([+-]?\d+)$/i;
const MALFORMED = Object.freeze({ micro: null, exact: false, malformed: true });
const MAX_EXPONENT = 60;

// "4.9999995e-7" -> "0.00000049999995". The decimal point is moved on the digit
// string itself; going through a float (toFixed) would round once here and a
// second time at the micro boundary, which can be off by one micro.
// Returns null when the text is not an exponent form or the exponent is absurd.
function expandExponent(s) {
  const m = s.match(EXPONENT_FORM);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return null;
  const exp = Number(m[4]);
  if (Math.abs(exp) > MAX_EXPONENT) return null;
  const digits = m[2] + (m[3] ?? "");
  const point = m[2].length + exp;
  if (point <= 0) return `${m[1]}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${m[1]}${digits}${"0".repeat(point - digits.length)}`;
  return `${m[1]}${digits.slice(0, point)}.${digits.slice(point)}`;
}

export function toMicro(value) {
  if (value == null) return { micro: null, exact: true };
  let s;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { ...MALFORMED };
    s = String(value);
  } else if (typeof value === "string") {
    s = value.trim();
    if (s === "") return { micro: null, exact: true };
  } else {
    return { ...MALFORMED };
  }
  if (/e/i.test(s)) {
    s = expandExponent(s);
    if (s === null) return { ...MALFORMED };
  }
  const m = s.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return { ...MALFORMED };
  const sign = m[1] === "-" ? -1 : 1;
  const frac = m[3] ?? "";
  let micro = Number(m[2] || "0") * 1e6 + Number((frac + "000000").slice(0, 6));
  const rest = frac.slice(6).replace(/0+$/, "");
  if (rest && Number(rest[0]) >= 5) micro += 1;
  if (!Number.isSafeInteger(micro)) return { ...MALFORMED };
  return { micro: micro === 0 ? 0 : sign * micro, exact: rest === "" };
}

const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

// -> { value } (null when absent) or { malformed: true }
function parsePrice(value) {
  if (value == null) return { value: null };
  if (typeof value === "number") return Number.isFinite(value) ? { value } : { malformed: true };
  if (typeof value !== "string") return { malformed: true };
  const s = value.trim();
  if (s === "") return { value: null };
  const n = PLAIN_NUMBER.test(s) ? Number(s) : NaN;
  return Number.isFinite(n) ? { value: n } : { malformed: true };
}

// API values are untrusted: short and printable before they go into a message.
const show = v => JSON.stringify(String(typeof v === "object" ? JSON.stringify(v) : v).replace(/[^\x20-\x7e]/g, "?").slice(0, 40));

function hashRow(r) {
  const key = JSON.stringify([
    r.proxy_wallet ?? null, r.timestamp ?? null, r.condition_id ?? null, r.type ?? null, r.size ?? null,
    r.usdc_size ?? null, r.transaction_hash ?? null, r.price ?? null, r.token_id ?? null, r.side ?? null, r.outcome_index ?? null,
  ]);
  return new Bun.CryptoHasher("sha256").update(key).digest("hex");
}

// Validates and normalises a whole page before anything is written. Throws on
// an unknown type or a malformed row, so a bad page stores nothing.
export function normalizePage(rows, stream, stats) {
  const allowed = STREAMS[stream].allowed;
  return rows.map((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new ProtocolError(`Activity row ${i} is not an object.`);
    if (typeof r.type !== "string") throw new ProtocolError(`Activity row ${i} has no type.`);
    if (!KNOWN_ACTIVITY_TYPES.includes(r.type)) throw new UnknownActivityTypeError(r.type, stream);
    if (!allowed.includes(r.type)) {
      throw new SyncError(`Stream "${stream}" returned a ${r.type} row it should not contain; the API's default type set may have changed. Nothing from this page was stored.`, { resumable: false });
    }
    if (!Number.isSafeInteger(r.timestamp) || r.timestamp <= 0) throw new ProtocolError(`Activity row ${i} has no valid timestamp.`);
    const size = toMicro(r.size);
    const usdc = toMicro(r.usdc_size);
    const parsedPrice = parsePrice(r.price);
    // A number that is present but unreadable is not the same as a missing one:
    // storing it as NULL would hide the difference, so the page is refused.
    for (const [field, bad] of [["size", size.malformed], ["usdc_size", usdc.malformed], ["price", parsedPrice.malformed]]) {
      if (bad) throw new ProtocolError(`Activity row ${i} has a malformed ${field} (${show(r[field])}). Nothing from this page was stored.`);
    }
    // The same holds for text and index fields: absent is NULL, the wrong type is
    // refused. A token id sent as a JSON number has already lost digits.
    for (const field of ["proxy_wallet", "condition_id", "token_id", "side", "transaction_hash"]) {
      if (r[field] != null && typeof r[field] !== "string") {
        throw new ProtocolError(`Activity row ${i} has a ${field} that is not text (${show(r[field])}). Nothing from this page was stored.`);
      }
    }
    if (r.outcome_index != null && !Number.isInteger(r.outcome_index)) {
      throw new ProtocolError(`Activity row ${i} has a malformed outcome_index (${show(r.outcome_index)}). Nothing from this page was stored.`);
    }
    if (stats) {
      if (!size.exact) stats.inexactMicro++;
      if (!usdc.exact) stats.inexactMicro++;
      if (size.micro == null) stats.nullSize++;
      if (usdc.micro == null) stats.nullUsdcSize++;
    }
    const price = parsedPrice.value;
    return {
      proxy_wallet: nonEmpty(r.proxy_wallet)?.toLowerCase() ?? null,
      ts: r.timestamp,
      type: r.type,
      condition_id: nonEmpty(r.condition_id)?.toLowerCase() ?? null,
      token_id: nonEmpty(r.token_id),
      side: nonEmpty(r.side),
      outcome_index: r.outcome_index ?? null,
      size_micro: size.micro,
      usdc_size_micro: usdc.micro,
      price,
      tx_hash: nonEmpty(r.transaction_hash)?.toLowerCase() ?? null,
      row_hash: hashRow(r),
      payload_json: JSON.stringify(r),
    };
  });
}

// Identity of a row for "is this stored row still in the API's answer": the
// normalised ledger columns, the same for a stored row and a freshly fetched one.
const ledgerKey = r => JSON.stringify([
  r.proxy_wallet, r.ts, r.type, r.condition_id, r.token_id, r.side, r.outcome_index, r.size_micro, r.usdc_size_micro, r.price, r.tx_hash,
]);

function checkOrder(rows, floorTs, what) {
  let prev = floorTs ?? -Infinity;
  for (const r of rows) {
    if (r.ts < prev) throw new ProtocolError(`${what}: rows are not in ascending timestamp order (${r.ts} after ${prev}). Nothing was stored.`);
    prev = r.ts;
  }
}

// ---------------------------------------------------------------- state

const filtersIdentity = stream => JSON.stringify(STREAMS[stream].filters);

// Filters are compared by content, not by serialisation: the same filters with
// their keys in another order must not look like a change (a change wipes the stream).
const canonicalFilters = o => JSON.stringify(Object.keys(o).sort().map(k => [k, String(o[k])]));
function sameFilters(storedJson, stream) {
  try {
    const stored = JSON.parse(storedJson);
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
    return canonicalFilters(stored) === canonicalFilters(STREAMS[stream].filters);
  } catch {
    return false;
  }
}

// Stops a walk that is not advancing: a cursor the API already issued in this
// walk, or a run of empty pages that still claim more data.
function loopGuard(stream, startCursor) {
  const seen = new Set(startCursor ? [startCursor] : []);
  let emptyRun = 0;
  return page => {
    if (page.nextCursor === null) return;
    if (seen.has(page.nextCursor)) {
      throw new ProtocolError(`${stream}: the API returned a cursor it had already issued in this walk; stopping instead of looping. Nothing from this page was stored.`);
    }
    seen.add(page.nextCursor);
    emptyRun = page.rows.length ? 0 : emptyRun + 1;
    if (emptyRun > MAX_EMPTY_PAGES) {
      throw new ProtocolError(`${stream}: ${emptyRun} empty pages in a row that each claim more data; stopping instead of looping.`);
    }
  };
}

function getState(db, wallet, stream) {
  return db.query("SELECT * FROM sync_state WHERE wallet = ? AND stream = ?").get(wallet, stream);
}

function sameCheckpoint(a, b) {
  return a && b && a.status === b.status && a.cursor === b.cursor && a.walk_start === b.walk_start && a.last_ts === b.last_ts && a.rows === b.rows;
}

function guard(db, wallet, stream, expected) {
  const now = getState(db, wallet, stream);
  if (!sameCheckpoint(now, expected)) {
    throw new SyncError(`sync_state for ${wallet}/${stream} changed underneath this run (another sync running?). Nothing from this page was stored.`);
  }
}

function insertRows(db, { wallet, stream, rows, runId, now }) {
  const maxSeq = db.query("SELECT COALESCE(MAX(seq), -1) AS m FROM raw_activity WHERE query_wallet = ? AND stream = ?").get(wallet, stream).m;
  const count = db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE query_wallet = ? AND stream = ? AND row_hash = ?");
  const insert = db.query(`
    INSERT INTO raw_activity (query_wallet, stream, seq, proxy_wallet, ts, type, condition_id, token_id, side, outcome_index,
      size_micro, usdc_size_micro, price, tx_hash, row_hash, dup_ordinal, payload_json, sync_run_id, fetched_at)
    VALUES ($query_wallet, $stream, $seq, $proxy_wallet, $ts, $type, $condition_id, $token_id, $side, $outcome_index,
      $size_micro, $usdc_size_micro, $price, $tx_hash, $row_hash, $dup_ordinal, $payload_json, $sync_run_id, $fetched_at)`);
  const inBatch = new Map();
  let seq = maxSeq + 1;
  for (const r of rows) {
    const before = inBatch.get(r.row_hash) ?? count.get(wallet, stream, r.row_hash).n;
    inBatch.set(r.row_hash, before + 1);
    insert.run({ ...r, query_wallet: wallet, stream, seq: seq++, dup_ordinal: before, sync_run_id: runId, fetched_at: now });
  }
}

function tableStats(db, wallet, stream) {
  return db.query(`SELECT COUNT(*) AS rows, MAX(ts) AS last_ts, MIN(ts) AS oldest_ts FROM raw_activity WHERE query_wallet = ? AND stream = ?`)
    .get(wallet, stream);
}

function ensureState(db, { wallet, stream, now, log }) {
  const identity = filtersIdentity(stream);
  return db.transaction(() => {
    const st = getState(db, wallet, stream);
    if (st && sameFilters(st.filters_json, stream)) return { state: st, reset: false };
    if (st) {
      log?.(`${stream}: stored rows were fetched with different filters (${st.filters_json}); re-backfilling this stream from scratch.`);
      db.query("DELETE FROM raw_activity WHERE query_wallet = ? AND stream = ?").run(wallet, stream);
      db.query("DELETE FROM sync_state WHERE wallet = ? AND stream = ?").run(wallet, stream);
    }
    db.query(`INSERT INTO sync_state (wallet, stream, status, filters_json, walk_start, cursor, rows, updated_at)
              VALUES (?, ?, 'backfilling', ?, 1, NULL, 0, ?)`).run(wallet, stream, identity, now);
    return { state: getState(db, wallet, stream), reset: Boolean(st) };
  }).immediate();
}

// ---------------------------------------------------------------- backfill

async function backfill(ctx, stream, result) {
  const { db, api, wallet, now, pageLimit, signal, counters, hooks, onProgress, runId } = ctx;
  let st = getState(db, wallet, stream);
  let fallbacks = 0;
  let checkAdvance = loopGuard(stream, st.cursor);
  while (true) {
    const filters = { ...STREAMS[stream].filters, start: st.walk_start, limit: pageLimit };
    let page;
    try {
      page = await api.activityPage({ user: wallet, filters, cursor: st.cursor, counters, signal });
    } catch (error) {
      if (!(st.cursor && isCursorRejection(error))) throw error;
      if (++fallbacks > MAX_CURSOR_FALLBACKS) {
        throw new SyncError(`${stream}: cursor rejected ${fallbacks} times in one run (last: ${error.message}). Stopping; rerun to retry.`);
      }
      st = cursorFallback(ctx, stream, st, error);
      result.cursorFallbacks++;
      // The walk restarts from a timestamp, so earlier positions are legitimately revisited.
      checkAdvance = loopGuard(stream, null);
      continue;
    }
    checkAdvance(page);
    const rows = normalizePage(page.rows, stream, result.quality);
    checkOrder(rows, st.last_ts, `${stream} backfill page`);
    await hooks?.beforeCommit?.({ stream, page: result.pages + 1, mode: "backfill" });
    const expected = st;
    db.transaction(() => {
      guard(db, wallet, stream, expected);
      insertRows(db, { wallet, stream, rows, runId, now: now() });
      const t = tableStats(db, wallet, stream);
      const done = page.nextCursor === null;
      db.query(`UPDATE sync_state SET cursor = $cursor, last_ts = $last_ts, oldest_ts = $oldest_ts, rows = $rows,
                  pages = pages + 1, status = $status, backfill_done_at = CASE WHEN $done THEN $now ELSE backfill_done_at END,
                  last_full_walk_at = CASE WHEN $done THEN $now ELSE last_full_walk_at END,
                  last_run_id = $run, error = NULL, updated_at = $now WHERE wallet = $wallet AND stream = $stream`).run({
        cursor: page.nextCursor, last_ts: t.last_ts, oldest_ts: t.oldest_ts, rows: t.rows, status: done ? "complete" : "backfilling",
        done: done ? 1 : 0, now: now(), run: runId, wallet, stream,
      });
    }).immediate();
    result.pages++;
    result.fetched += rows.length;
    result.inserted += rows.length;
    st = getState(db, wallet, stream);
    onProgress?.({ stream, mode: "backfill", page: result.pages, rows: st.rows, lastTs: st.last_ts });
    await hooks?.afterCommit?.({ stream, page: result.pages, mode: "backfill" });
    if (st.status === "complete") return;
  }
}

// Deterministic recovery from a rejected cursor: drop every row at or after the
// last committed timestamp (rows sharing that timestamp may be split across the
// page boundary) and restart the walk at that timestamp. `start` is inclusive.
function cursorFallback(ctx, stream, st, error) {
  const { db, wallet, now, log } = ctx;
  const boundary = st.last_ts ?? 1;
  log?.(`${stream}: cursor rejected (${error.message}); refetching from ts ${boundary}.`);
  db.transaction(() => {
    guard(db, wallet, stream, st);
    db.query("DELETE FROM raw_activity WHERE query_wallet = ? AND stream = ? AND ts >= ?").run(wallet, stream, boundary);
    const t = tableStats(db, wallet, stream);
    db.query(`UPDATE sync_state SET cursor = NULL, walk_start = $boundary, last_ts = $last_ts, oldest_ts = $oldest_ts, rows = $rows,
                cursor_fallbacks = cursor_fallbacks + 1, updated_at = $now WHERE wallet = $wallet AND stream = $stream`).run({
      boundary, last_ts: t.last_ts, oldest_ts: t.oldest_ts, rows: t.rows, now: now(), wallet, stream,
    });
  }).immediate();
  return getState(db, wallet, stream);
}

// ---------------------------------------------------------------- incremental

async function incremental(ctx, stream, result) {
  const { db, api, wallet, now, pageLimit, signal, counters, hooks, onProgress, runId, overlapSec, allowShrink, log } = ctx;
  const st = getState(db, wallet, stream);
  const sinceFullWalk = now() - (st.last_full_walk_at ?? st.backfill_done_at ?? 0);
  const due = sinceFullWalk >= ctx.fullWalkEverySec;
  const full = ctx.fullWalk || st.last_ts == null || st.rows <= ctx.fullWalkMaxRows || (due && st.rows <= FULL_WALK_AUTO_MAX_ROWS);
  if (!full && due) {
    log?.(`${stream}: ${st.rows} rows is too many for an automatic full re-walk, so a row back-dated by more than ${overlapSec}s would be missed. Run sync with --full to re-check the whole history.`);
  }
  const windowStart = full ? 1 : Math.max(1, st.last_ts - overlapSec);
  result.windowStart = windowStart;
  result.fullWalk = full;

  let rows;
  for (let restarts = 0; ; restarts++) {
    rows = [];
    let cursor = null;
    let pages = 0;
    const checkAdvance = loopGuard(stream, null);
    try {
      do {
        const filters = { ...STREAMS[stream].filters, start: windowStart, limit: pageLimit };
        const page = await api.activityPage({ user: wallet, filters, cursor, counters, signal });
        checkAdvance(page);
        const normalized = normalizePage(page.rows, stream, result.quality);
        checkOrder(normalized, rows.length ? rows[rows.length - 1].ts : windowStart, `${stream} incremental page`);
        rows.push(...normalized);
        cursor = page.nextCursor;
        pages++;
        onProgress?.({ stream, mode: "incremental", page: pages, rows: rows.length, lastTs: rows.at(-1)?.ts ?? null });
      } while (cursor);
      result.pages += pages;
      break;
    } catch (error) {
      if (!(cursor && isCursorRejection(error))) throw error;
      if (restarts + 1 > MAX_CURSOR_FALLBACKS) throw new SyncError(`${stream}: cursor rejected repeatedly during incremental sync. Nothing was stored; rerun.`);
      result.cursorFallbacks++;
    }
  }
  result.fetched += rows.length;
  await hooks?.beforeCommit?.({ stream, page: result.pages, mode: "incremental" });

  db.transaction(() => {
    guard(db, wallet, stream, st);
    const old = db.query(`SELECT row_hash, payload_json, proxy_wallet, ts, type, condition_id, token_id, side, outcome_index,
                            size_micro, usdc_size_micro, price, tx_hash
                          FROM raw_activity WHERE query_wallet = ? AND stream = ? AND ts >= ? ORDER BY seq`)
      .all(wallet, stream, windowStart);
    // Compare by content, not by count: a window that drops a stored row while a
    // new one arrives has the same length. The comparison uses the normalised
    // ledger fields, so neither a change to display text (title, profile name)
    // nor a change in how the API formats a value (99.99 vs "99.990", hash case)
    // looks like a lost row.
    const unmatched = new Map();
    for (const r of old) unmatched.set(ledgerKey(r), (unmatched.get(ledgerKey(r)) ?? 0) + 1);
    for (const r of rows) {
      const k = ledgerKey(r);
      const n = unmatched.get(k) ?? 0;
      if (n > 0) unmatched.set(k, n - 1);
    }
    const lost = [...unmatched.values()].reduce((a, b) => a + b, 0);
    if (lost > 0 && !allowShrink) {
      throw new SyncError(
        `${stream}: ${lost} of the ${old.length} rows stored for the window starting ${windowStart} are missing from the API's response (${rows.length} rows returned). ` +
        `Refusing to delete rows (possible API degradation or a chain reorg). Nothing was changed; rerun later, or pass --allow-shrink to accept.`,
        { resumable: true },
      );
    }
    const before = old.map(r => r.row_hash + r.payload_json);
    const after = rows.map(r => r.row_hash + r.payload_json);
    const remaining = new Map();
    for (const k of before) remaining.set(k, (remaining.get(k) ?? 0) + 1);
    let added = 0;
    for (const k of after) {
      const n = remaining.get(k) ?? 0;
      if (n > 0) remaining.set(k, n - 1);
      else added++;
    }
    const removed = [...remaining.values()].reduce((a, b) => a + b, 0);
    const reordered = added === 0 && removed === 0 && before.some((k, i) => k !== after[i]);
    result.deleted += old.length;
    result.inserted += rows.length;
    result.added += added;
    result.removed += removed;
    result.reordered = result.reordered || reordered;

    db.query("DELETE FROM raw_activity WHERE query_wallet = ? AND stream = ? AND ts >= ?").run(wallet, stream, windowStart);
    insertRows(db, { wallet, stream, rows, runId, now: now() });
    const t = tableStats(db, wallet, stream);
    db.query(`UPDATE sync_state SET last_ts = $last_ts, oldest_ts = $oldest_ts, rows = $rows, last_incremental_at = $now,
                last_full_walk_at = CASE WHEN $full THEN $now ELSE last_full_walk_at END,
                last_run_id = $run, error = NULL, updated_at = $now WHERE wallet = $wallet AND stream = $stream`).run({
      last_ts: t.last_ts, oldest_ts: t.oldest_ts, rows: t.rows, now: now(), run: runId, wallet, stream, full: full ? 1 : 0,
    });
  }).immediate();
}

// ---------------------------------------------------------------- entry point

export async function syncWalletActivity({
  db, api, wallet, runId, counters, signal, hooks, onProgress, log,
  now = () => Math.floor(Date.now() / 1000), overlapSec = DEFAULT_OVERLAP_SEC, pageLimit = DEFAULT_PAGE_LIMIT,
  allowShrink = false, streams = Object.keys(STREAMS),
  fullWalk = false, fullWalkMaxRows = FULL_WALK_MAX_ROWS, fullWalkEverySec = FULL_WALK_EVERY_SEC,
}) {
  if (!Number.isFinite(overlapSec) || overlapSec < 0) throw new RangeError(`overlapSec must be a non-negative number (got ${overlapSec}).`);
  const ctx = { db, api, wallet, runId, counters, signal, hooks, onProgress, log, now, overlapSec, pageLimit, allowShrink, fullWalk, fullWalkMaxRows, fullWalkEverySec };
  const results = {};
  for (const stream of streams) {
    const { state, reset } = ensureState(db, { wallet, stream, now: now(), log });
    const result = {
      mode: state.status === "complete" ? "incremental" : (state.cursor ? "backfill_resume" : "backfill"),
      reset, pages: 0, fetched: 0, inserted: 0, deleted: 0, added: 0, removed: 0, reordered: false, cursorFallbacks: 0,
      windowStart: null, fullWalk: false, quality: { inexactMicro: 0, nullSize: 0, nullUsdcSize: 0 },
    };
    results[stream] = result;
    try {
      if (state.status === "complete") await incremental(ctx, stream, result);
      else await backfill(ctx, stream, result);
    } catch (error) {
      try {
        db.query("UPDATE sync_state SET error = ?, updated_at = ? WHERE wallet = ? AND stream = ?")
          .run(String(error?.message ?? error).slice(0, 1000), now(), wallet, stream);
      } catch {}
      error.partialResults = results;
      throw error;
    }
  }
  return results;
}
