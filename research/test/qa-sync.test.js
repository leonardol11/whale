// QA/Security (Phase 2a review): tests that try to break the activity sync.
// A failing test here is a finding; see the QA report for severity and fix.
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { dumpTables } from "../db/dump.js";
import { openDb } from "../db/db.js";
import { createDataApi } from "../sources/data-api.js";
import { ensureWallet } from "../sources/resolve.js";
import { finishRun, newRunCounters, startRun } from "../sync/runs.js";
import { normalizePage, syncWalletActivity } from "../sync/wallet-sync.js";
import { fakePolymarket, fixedNow, makeHistory, tempDb, testHttp, WALLET } from "./helpers.js";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

function setup(fake, httpOpts) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  ensureWallet(t.db, WALLET, { now: 1 });
  const http = testHttp(fake, httpOpts);
  return { ...t, http, api: createDataApi(http) };
}

async function sync(env, opts = {}) {
  const now = opts.now ?? fixedNow();
  const db = opts.db ?? env.db;
  const runId = startRun(db, { wallet: WALLET, now: now() });
  const counters = newRunCounters();
  try {
    const res = await syncWalletActivity({ db, api: env.api, wallet: WALLET, runId, counters, now, pageLimit: 100, ...opts });
    finishRun(db, runId, { status: "ok", counters, now: now() });
    return res;
  } catch (e) {
    finishRun(db, runId, { status: "error", counters, error: e.message, now: now() });
    throw e;
  }
}

const ACT = { tables: ["raw_activity", "sync_state"] };
const page = (data, hasMore, cursor) =>
  new Response(JSON.stringify({ data, pagination: { limit: 100, has_more: hasMore, next_cursor: cursor } }), { status: 200 });
const count = (db, where = "1=1") => db.query(`SELECT COUNT(*) AS n FROM raw_activity WHERE ${where}`).get().n;

async function referenceDump(history) {
  const fake = fakePolymarket({ history });
  const env = setup(fake);
  await sync(env);
  return dumpTables(env.db, ACT);
}

describe("qa: pagination loops", () => {
  // The API (or a proxy in front of it) repeating a cursor with empty pages makes
  // backfill spin forever: there is no repeated-cursor or empty-page guard.
  test("qa: backfill stops on a repeated cursor with empty has_more pages", async () => {
    const fake = fakePolymarket({ history: makeHistory({ n: 50 }) });
    let n = 0;
    fake.fault = u => {
      if (u.pathname !== "/v2/activity" || u.searchParams.get("type") === "TIP") return null;
      // safety valve so the test terminates: after 60 calls end the walk
      return ++n < 60 ? page([], true, "c2FtZQ==") : page([], false, null);
    };
    const env = setup(fake);
    const outcome = await sync(env, { streams: ["activity"] }).then(() => "completed", e => e.name);
    expect(n).toBeLessThan(10); // a loop guard should stop within a few pages
    expect(outcome).not.toBe("completed");
  });

  test("qa: incremental stops on a repeated cursor that keeps returning rows at one timestamp", async () => {
    const history = makeHistory({ n: 30 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env, { streams: ["activity"] });
    const last = history.filter(r => r.type !== "TIP").at(-1);
    const { __sq, ...row } = last;
    let n = 0;
    fake.fault = u => {
      if (u.pathname !== "/v2/activity") return null;
      return ++n < 60 ? page([row], true, "c2FtZQ==") : page([], false, null);
    };
    // No order violation (same ts), so only a cursor/loop guard can catch this;
    // without one every repetition is accumulated in memory and then stored.
    const outcome = await sync(env, { streams: ["activity"] }).then(() => "completed", e => e.name);
    // every repetition was stored as a "genuine identical fill" (dup_ordinal 1, 2, ...)
    const copies = count(env.db, `stream = 'activity' AND row_hash = (SELECT row_hash FROM raw_activity WHERE tx_hash = '${row.transaction_hash}' LIMIT 1)`);
    expect({ requests: Math.min(n, 10), copies, outcome }).toEqual({ requests: Math.min(n, 10), copies: 1, outcome: expect.not.stringMatching(/^completed$/) });
    expect(n).toBeLessThan(10);
  });

  test("qa (confirm): has_more without a cursor and out-of-order rows are refused", async () => {
    const fake = fakePolymarket({ history: makeHistory({ n: 20 }) });
    fake.fault = u => (u.pathname === "/v2/activity" ? page([], true, null) : null);
    const env = setup(fake);
    await expect(sync(env)).rejects.toThrow(/no next_cursor/);
    const h = makeHistory({ n: 20 }).filter(r => r.type !== "TIP").map(({ __sq, ...r }) => r);
    fake.fault = u => (u.pathname === "/v2/activity" ? page([h[5], h[1]].map((r, i) => ({ ...r, timestamp: r.timestamp + (i ? -100 : 100) })), false, null) : null);
    await expect(sync(env)).rejects.toThrow(/ascending/);
    expect(count(env.db)).toBe(0);
  });
});

describe("qa: incremental window", () => {
  // Rows that become visible later than the overlap window (Polymarket backfills,
  // indexer lag > overlap, new types back-dated) are never fetched, and nothing
  // records that the stored history may be incomplete.
  test("qa: a row that appears later with a timestamp older than the overlap is never picked up", async () => {
    const history = makeHistory({ n: 400, seed: 61 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env);
    const last = history.at(-1);
    fake.history = history.concat([{ ...last, type: "TRADE", timestamp: last.timestamp - 7200, transaction_hash: "0x" + "9".repeat(64), __sq: 999999 }]);
    await sync(env); // incremental, default overlap 3600s
    await sync(env);
    expect(count(env.db)).toBe(fake.history.length);
  });

  // The shrink guard compares counts only. A degraded window that drops a stored
  // row while one new row arrives has the same count and silently deletes history.
  test("qa: a window that loses one stored row while gaining a new one is not refused", async () => {
    const history = makeHistory({ n: 400, seed: 62 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env);
    const st = env.db.query("SELECT last_ts FROM sync_state WHERE stream = 'activity'").get();
    const victim = history.findLast(r => r.type === "TRADE" && r.timestamp >= st.last_ts - 3600 && r.timestamp < st.last_ts);
    expect(victim).toBeDefined();
    const last = history.at(-1);
    fake.history = history.filter(r => r !== victim)
      .concat([{ ...last, type: "TRADE", timestamp: last.timestamp + 5, transaction_hash: "0x" + "8".repeat(64), __sq: 999999 }]);
    const outcome = await sync(env).then(r => r, e => e);
    const kept = count(env.db, `tx_hash = '${victim.transaction_hash}'`);
    // either the run refuses (as it does for a pure shrink) or the stored row survives
    expect(outcome instanceof Error || kept === 1).toBe(true);
  });

  // ensureState compares filters_json as a raw string: a key-order-only change in
  // STREAMS (or a schema edit) wipes every stored row before the first page is
  // fetched, so an API outage right after leaves the wallet with nothing.
  test("qa: an equivalent filters_json (key order only) wipes stored history even if the API is down", async () => {
    const history = makeHistory({ n: 300, seed: 63 });
    const fake = fakePolymarket({ history });
    const env = setup(fake, { maxRetries: 0 });
    await sync(env);
    const before = count(env.db);
    const st = env.db.query("SELECT filters_json FROM sync_state WHERE stream = 'activity'").get();
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(st.filters_json)).reverse()));
    expect(reordered).not.toBe(st.filters_json);
    env.db.query("UPDATE sync_state SET filters_json = ? WHERE stream = 'activity'").run(reordered);
    fake.fault = () => new Response("{}", { status: 503 });
    await expect(sync(env)).rejects.toThrow();
    expect(count(env.db, "stream = 'activity'")).toBe(before - count(env.db, "stream = 'activity_tip'"));
  });
});

describe("qa: concurrency", () => {
  test("qa (confirm): two concurrent backfills of one wallet on two connections end identical to one run", async () => {
    const history = makeHistory({ n: 900, seed: 64 });
    const reference = await referenceDump(history);
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    const db2 = openDb(env.path);
    cleanups.push(() => db2.close());
    const results = await Promise.allSettled([sync(env), sync(env, { db: db2 })]);
    // at least one finishes; a loser must fail loudly, never interleave rows
    expect(results.some(r => r.status === "fulfilled")).toBe(true);
    for (const r of results) if (r.status === "rejected") expect(r.reason.message).toMatch(/changed underneath|database is locked|busy/i);
    if (results.some(r => r.status === "rejected")) await sync(env);
    expect(dumpTables(env.db, ACT)).toBe(reference);
  });

  test("qa: a second run marks a still-running first run as interrupted", async () => {
    const t = tempDb();
    cleanups.push(t.cleanup);
    ensureWallet(t.db, WALLET, { now: 1 });
    const a = startRun(t.db, { wallet: WALLET, now: 10 });
    startRun(t.db, { wallet: WALLET, now: 11 }); // concurrent run starts while A is alive
    // A is still running; it should not be labelled interrupted
    expect(t.db.query("SELECT status FROM sync_runs WHERE id = ?").get(a).status).toBe("running");
  });
});

describe("qa: numeric integrity", () => {
  const row = over => ({
    proxy_wallet: WALLET, timestamp: 1_750_000_000, condition_id: "0x" + "1".repeat(64), type: "TRADE", size: 1, usdc_size: 0.5,
    transaction_hash: "0x" + "2".repeat(64), price: 0.5, token_id: "1", side: "BUY", outcome_index: 0, ...over,
  });

  // A malformed number ("abc", "1e21", 1e21) is stored as NULL and counted as
  // "null size", exactly like a field that was absent: malformed and missing are
  // indistinguishable afterwards, and an overflow is reported as exact.
  test("qa: a malformed numeric field is not silently stored as missing", () => {
    for (const bad of ["abc", "1,000", "0x10", 1e21, "1e21", true]) {
      const stats = { inexactMicro: 0, nullSize: 0, nullUsdcSize: 0 };
      let threw = false;
      try {
        normalizePage([row({ size: bad })], "activity", stats);
      } catch {
        threw = true;
      }
      expect({ bad, flagged: threw || stats.inexactMicro > 0 }).toEqual({ bad, flagged: true });
    }
  });
});

describe("qa: terminal output", () => {
  // `side` and `condition_id` come from the API unvalidated and are printed raw by
  // `cli.js status`, so an API row can inject terminal escape sequences.
  test("qa: API text in side / condition_id cannot reach the terminal as escape sequences", () => {
    const t = tempDb();
    cleanups.push(t.cleanup);
    ensureWallet(t.db, WALLET, { now: 1 });
    const run = startRun(t.db, { wallet: WALLET, now: 1 });
    const evilCid = "0x\x1b]0;pwned\x07\x1b[2J";
    t.db.query(`INSERT INTO raw_activity (query_wallet, stream, seq, ts, type, condition_id, side, row_hash, dup_ordinal, payload_json, sync_run_id, fetched_at)
                VALUES (?, 'activity', 0, 100, 'TRADE', ?, ?, 'h', 0, '{}', ?, 1)`).run(WALLET, evilCid, "\x1b[31mBUY\x1b]8;;https://evil.example\x07", run);
    t.db.query(`INSERT INTO markets (condition_id, metadata_status, final, first_requested_at, fetched_at) VALUES (?, 'missing', 0, 1, 1)`).run(evilCid);
    t.db.close();
    const out = Bun.spawnSync(["bun", new URL("../cli.js", import.meta.url).pathname, "status", WALLET, "--db", t.path]);
    const text = out.stdout.toString() + out.stderr.toString();
    expect(text).toContain("Rows by type");
    expect(text.includes("\x1b")).toBe(false);
  });
});
