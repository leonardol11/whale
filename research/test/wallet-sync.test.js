import { afterEach, describe, expect, test } from "bun:test";
import { dumpTables } from "../db/dump.js";
import { createDataApi } from "../sources/data-api.js";
import { ensureWallet } from "../sources/resolve.js";
import { finishRun, newRunCounters, startRun } from "../sync/runs.js";
import { STREAMS, syncWalletActivity, toMicro, UnknownActivityTypeError } from "../sync/wallet-sync.js";
import { fakePolymarket, fixedNow, makeHistory, OTHER_PROXY, tempDb, testHttp, WALLET } from "./helpers.js";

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
  const runId = startRun(env.db, { wallet: WALLET, now: now() });
  const counters = newRunCounters();
  try {
    const res = await syncWalletActivity({ db: env.db, api: env.api, wallet: WALLET, runId, counters, now, pageLimit: 100, ...opts });
    finishRun(env.db, runId, { status: "ok", counters, now: now() });
    return res;
  } catch (e) {
    finishRun(env.db, runId, { status: "error", counters, error: e.message, now: now() });
    throw e;
  }
}

const ACT = { tables: ["raw_activity", "sync_state"] };

async function referenceDump(history) {
  const fake = fakePolymarket({ history });
  const env = setup(fake);
  await sync(env);
  return dumpTables(env.db, ACT);
}

class Kill extends Error {}

describe("backfill", () => {
  test("stores every row of both streams with provenance, nulls and multiplicity", async () => {
    const history = makeHistory({ n: 1200 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    const res = await sync(env);
    expect(res.activity.mode).toBe("backfill");
    const n = env.db.query("SELECT COUNT(*) AS n FROM raw_activity").get().n;
    expect(n).toBe(history.length);
    // every type, including deposits, withdrawals and opt-in TIP
    const types = env.db.query("SELECT DISTINCT type FROM raw_activity ORDER BY 1").all().map(r => r.type);
    for (const t of ["TRADE", "REDEEM", "DEPOSIT", "WITHDRAWAL", "TIP", "YIELD"]) expect(types).toContain(t);
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE stream = 'activity_tip' AND type != 'TIP'").get().n).toBe(0);
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE stream = 'activity' AND type = 'TIP'").get().n).toBe(0);
    // the same filters were re-sent on every page
    const pages = fake.requests.filter(r => r.startsWith("/v2/activity"));
    for (const p of pages) {
      const q = new URLSearchParams(p.split("?")[1]);
      expect(q.get("exclude_deposits_withdrawals")).toBe("false");
      expect(q.get("start")).toBe("1");
      expect(q.get("sort_direction")).toBe("ASC");
    }
    // rows of a merged feed are stored under their own proxy wallet
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE proxy_wallet = ? AND query_wallet = ?").get(OTHER_PROXY, WALLET).n)
      .toBe(history.filter(r => r.proxy_wallet === OTHER_PROXY).length);
    // missing numeric fields stay NULL
    const missing = history.filter(r => !("size" in r)).length;
    expect(missing).toBeGreaterThan(0);
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE size_micro IS NULL AND usdc_size_micro IS NULL AND price IS NULL").get().n).toBe(missing);
    // empty strings from the API are NULL, not ''
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE condition_id = '' OR token_id = '' OR side = ''").get().n).toBe(0);
    // payload kept verbatim
    const one = env.db.query("SELECT payload_json FROM raw_activity WHERE stream='activity' ORDER BY seq LIMIT 1").get();
    const { __sq, ...first } = history.filter(r => r.type !== "TIP")[0];
    expect(JSON.parse(one.payload_json)).toEqual(first);
    // state is complete and consistent
    for (const s of env.db.query("SELECT * FROM sync_state").all()) {
      expect(s.status).toBe("complete");
      expect(s.cursor).toBeNull();
      expect(s.rows).toBe(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE stream = ?").get(s.stream).n);
    }
  });

  test("identical rows survive backfill and incremental with their multiplicity", async () => {
    const history = makeHistory({ n: 1200 });
    const key = r => JSON.stringify({ ...r, __sq: undefined });
    const counts = new Map();
    for (const r of history) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1);
    const maxMult = Math.max(...counts.values());
    expect(maxMult).toBeGreaterThan(1);
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    const check = () => {
      const got = env.db.query("SELECT row_hash, COUNT(*) AS n, MAX(dup_ordinal) AS mo FROM raw_activity GROUP BY query_wallet, stream, row_hash HAVING n > 1").all();
      expect(got.length).toBeGreaterThan(0);
      for (const g of got) expect(g.mo).toBe(g.n - 1);
      expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity").get().n).toBe(history.length);
    };
    await sync(env);
    check();
    // a large overlap puts every duplicate group inside the replaced window
    await sync(env, { overlapSec: 10 ** 9 });
    check();
  });
});

describe("kill and resume", () => {
  test("killing after N committed pages and restarting gives tables identical to an uninterrupted run", async () => {
    const history = makeHistory({ n: 1500, seed: 11 });
    const reference = await referenceDump(history);
    for (const killAfter of [1, 4, 9, 15]) {
      const fake = fakePolymarket({ history });
      const env = setup(fake);
      let committed = 0;
      await expect(sync(env, { hooks: { afterCommit: () => { if (++committed === killAfter) throw new Kill("killed"); } } })).rejects.toThrow("killed");
      const mid = env.db.query("SELECT COUNT(*) AS n FROM raw_activity").get().n;
      expect(mid).toBeGreaterThan(0);
      await sync(env);
      expect(dumpTables(env.db, ACT)).toBe(reference);
    }
  });

  test("a kill between fetch and commit loses only that page", async () => {
    const history = makeHistory({ n: 900, seed: 12 });
    const reference = await referenceDump(history);
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    let seen = 0;
    await expect(sync(env, { hooks: { beforeCommit: () => { if (++seen === 3) throw new Kill("killed before commit"); } } })).rejects.toThrow();
    expect(env.db.query("SELECT pages FROM sync_state WHERE stream = 'activity'").get().pages).toBe(2);
    await sync(env);
    expect(dumpTables(env.db, ACT)).toBe(reference);
  });

  test("an abort while a request is in flight (several points) then restart", async () => {
    const history = makeHistory({ n: 1000, seed: 13 });
    const reference = await referenceDump(history);
    for (const atRequest of [2, 5, 8]) {
      const fake = fakePolymarket({ history });
      const env = setup(fake);
      const ctl = new AbortController();
      fake.fault = (u, n) => {
        if (n === atRequest) ctl.abort(new Kill("SIGKILL"));
        return null;
      };
      await expect(sync(env, { signal: ctl.signal })).rejects.toThrow();
      fake.fault = null;
      await sync(env);
      expect(dumpTables(env.db, ACT)).toBe(reference);
    }
  });
});

describe("incremental", () => {
  test("running incremental twice changes nothing", async () => {
    const history = makeHistory({ n: 800, seed: 21 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env);
    const after1 = dumpTables(env.db, ACT);
    const r2 = await sync(env);
    expect(r2.activity.mode).toBe("incremental");
    expect(r2.activity.added + r2.activity.removed).toBe(0);
    expect(dumpTables(env.db, ACT)).toBe(after1);
    const r3 = await sync(env);
    expect(r3.activity.added + r3.activity.removed).toBe(0);
    expect(dumpTables(env.db, ACT)).toBe(after1);
  });

  test("new rows (including ones at the last timestamp) are picked up and equal a fresh backfill", async () => {
    const history = makeHistory({ n: 800, seed: 22 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env);
    const last = history.at(-1);
    // a late row at the same timestamp as the last stored one, and later rows
    const more = [
      { ...last, transaction_hash: "0x" + "e".repeat(64), __sq: 100000 },
      { ...last, timestamp: last.timestamp + 10, transaction_hash: "0x" + "f".repeat(64), __sq: 100001 },
      { ...last, timestamp: last.timestamp + 10, transaction_hash: "0x" + "f".repeat(64), __sq: 100002 },
    ];
    fake.history = history.concat(more);
    const r = await sync(env);
    expect(r.activity.added + r.activity_tip.added).toBe(3);
    expect(dumpTables(env.db, ACT)).toBe(await referenceDump(fake.history));
  });

  test("refuses to delete rows when the API returns fewer rows than stored for the window", async () => {
    const history = makeHistory({ n: 500, seed: 23 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env);
    const before = dumpTables(env.db, ACT);
    fake.history = history.slice(0, -5);
    await expect(sync(env)).rejects.toThrow(/Refusing to delete/);
    expect(dumpTables(env.db, ACT)).toBe(before);
    await sync(env, { allowShrink: true });
    expect(dumpTables(env.db, ACT)).toBe(await referenceDump(fake.history));
  });
});

describe("rejected cursor fallback", () => {
  test("a stored cursor that is rejected on resume falls back to start=last_ts and ends identical", async () => {
    const history = makeHistory({ n: 1500, seed: 31 });
    const reference = await referenceDump(history);
    for (const killAfter of [2, 6]) {
      const fake = fakePolymarket({ history });
      const env = setup(fake);
      let committed = 0;
      await expect(sync(env, { hooks: { afterCommit: () => { if (++committed === killAfter) throw new Kill("killed"); } } })).rejects.toThrow();
      const st = env.db.query("SELECT * FROM sync_state WHERE stream = 'activity'").get();
      expect(st.cursor).not.toBeNull();
      // the last committed timestamp group is split across the page boundary in this fixture
      fake.invalidateCursors();
      const res = await sync(env);
      expect(res.activity.cursorFallbacks).toBe(1);
      const restart = fake.requests.filter(r => r.startsWith("/v2/activity") && !r.includes("cursor=") && r.includes(`start=${st.last_ts}`));
      expect(restart.length).toBe(1);
      // rows are identical; only walk_start in sync_state records the fallback
      expect(dumpTables(env.db, { tables: ["raw_activity"] })).toBe(reference.split("## sync_state")[0]);
    }
  });

  test("a cursor rejected every time stops with a resumable error and keeps committed rows", async () => {
    const history = makeHistory({ n: 600, seed: 32 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    fake.fault = u => (u.searchParams.get("cursor") ? new Response(JSON.stringify({ error: "invalid cursor", code: "invalid_request" }), { status: 400 }) : null);
    await expect(sync(env)).rejects.toThrow(/cursor rejected/);
    const st = env.db.query("SELECT * FROM sync_state WHERE stream = 'activity'").get();
    expect(st.rows).toBe(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE stream = 'activity'").get().n);
    fake.fault = null;
    await sync(env);
    expect(dumpTables(env.db, { tables: ["raw_activity"] })).toBe((await referenceDump(history)).split("## sync_state")[0]);
  });
});

describe("error storms", () => {
  const storm = (rate, seed) => {
    let s = seed;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    return () => {
      const x = rnd();
      if (x < rate / 3) return new Response("{}", { status: 429, headers: { "retry-after": "1" } });
      if (x < (2 * rate) / 3) return new Response(JSON.stringify({ error: "request_timeout", code: "request_timeout" }), { status: 503 });
      if (x < rate) throw new TypeError("socket hang up");
      return null;
    };
  };

  test("429/5xx/network storms with enough retries end in a complete, identical result", async () => {
    const history = makeHistory({ n: 1200, seed: 41 });
    const reference = await referenceDump(history);
    const fake = fakePolymarket({ history });
    fake.fault = storm(0.5, 99);
    const env = setup(fake, { maxRetries: 30, deadlineMs: 10 ** 9 });
    await sync(env);
    expect(dumpTables(env.db, ACT)).toBe(reference);
    const stats = env.http.stats();
    expect(stats.retries).toBeGreaterThan(5);
    expect(stats.rateLimited).toBeGreaterThan(0);
    expect(stats.serverErrors).toBeGreaterThan(0);
    expect(stats.networkErrors).toBeGreaterThan(0);
  });

  test("a storm that outlasts the retries ends in a clear resumable error, never silent partial data", async () => {
    const history = makeHistory({ n: 1200, seed: 42 });
    const reference = await referenceDump(history);
    const fake = fakePolymarket({ history });
    let n = 0;
    fake.fault = u => (u.pathname === "/v2/activity" && ++n > 4 ? new Response("{}", { status: 503 }) : null);
    const env = setup(fake, { maxRetries: 3 });
    const err = await sync(env).catch(e => e);
    expect(err.name).toBe("RetriesExhaustedError");
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/rerun to resume/);
    // what is stored is exactly the committed pages, with a resumable checkpoint
    const st = env.db.query("SELECT * FROM sync_state WHERE stream = 'activity'").get();
    expect(st.status).toBe("backfilling");
    expect(st.cursor).not.toBeNull();
    expect(st.rows).toBe(400);
    expect(st.error).toMatch(/Gave up/);
    const seqs = env.db.query("SELECT seq FROM raw_activity WHERE stream = 'activity' ORDER BY seq").all().map(r => r.seq);
    expect(seqs).toEqual([...Array(400).keys()]);
    const run = env.db.query("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1").get();
    expect(run.status).toBe("error");
    fake.fault = null;
    await sync(env);
    expect(dumpTables(env.db, ACT)).toBe(reference);
  });
});

describe("fail loud", () => {
  test("an unknown activity type stops the sync and stores nothing from that page", async () => {
    const history = makeHistory({ n: 450, seed: 51 });
    const target = history.findIndex((r, i) => i > 250 && r.type === "TRADE");
    history[target] = { ...history[target], type: "SOMETHING_NEW" };
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    const err = await sync(env).catch(e => e);
    expect(err).toBeInstanceOf(UnknownActivityTypeError);
    expect(err.message).toMatch(/SOMETHING_NEW/);
    const stored = env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE stream = 'activity'").get().n;
    expect(stored % 100).toBe(0);
    expect(stored).toBeLessThanOrEqual(target);
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE type = 'SOMETHING_NEW'").get().n).toBe(0);
    expect(env.db.query("SELECT error FROM sync_state WHERE stream = 'activity'").get().error).toMatch(/Unknown activity type/);
  });

  test("a row without a timestamp is rejected, not stored", async () => {
    const history = makeHistory({ n: 50, seed: 52 });
    const fake = fakePolymarket({ history });
    fake.fault = u => {
      if (u.pathname !== "/v2/activity" || u.searchParams.get("type") === "TIP") return null;
      return new Response(JSON.stringify({ data: [{ type: "TRADE", size: 1 }], pagination: { limit: 100, has_more: false, next_cursor: null } }), { status: 200 });
    };
    const env = setup(fake);
    await expect(sync(env)).rejects.toThrow(/timestamp/);
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity").get().n).toBe(0);
  });

  test("streams request TIP explicitly and everything else by omitting type", () => {
    expect(STREAMS.activity.filters.type).toBeUndefined();
    expect(STREAMS.activity.filters.exclude_deposits_withdrawals).toBe("false");
    expect(STREAMS.activity_tip.filters.type).toBe("TIP");
  });
});

describe("toMicro", () => {
  test("exact conversion, nulls stay null", () => {
    expect(toMicro(8.32248)).toEqual({ micro: 8322480, exact: true });
    expect(toMicro(50.294116)).toEqual({ micro: 50294116, exact: true });
    expect(toMicro("0.5")).toEqual({ micro: 500000, exact: true });
    expect(toMicro(0)).toEqual({ micro: 0, exact: true });
    expect(toMicro(1e-7)).toEqual({ micro: 0, exact: false });
    expect(toMicro(0.0000015)).toEqual({ micro: 2, exact: false });
    expect(toMicro(-2.5)).toEqual({ micro: -2500000, exact: true });
    expect(toMicro(undefined).micro).toBeNull();
    expect(toMicro(null).micro).toBeNull();
    expect(toMicro("").micro).toBeNull();
    expect(toMicro("abc").micro).toBeNull();
    expect(toMicro(NaN).micro).toBeNull();
  });
});
