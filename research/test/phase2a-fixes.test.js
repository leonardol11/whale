// Behaviour added while closing the Phase 2a QA findings that the QA tests do
// not pin down themselves.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate.js";
import { createDataApi } from "../sources/data-api.js";
import { createHttp } from "../sources/http.js";
import { ensureWallet } from "../sources/resolve.js";
import { demoteInvalidFinals, resolvedPayouts } from "../sync/market-sync.js";
import { finishRun, newRunCounters, startRun } from "../sync/runs.js";
import { FULL_WALK_EVERY_SEC, normalizePage, syncWalletActivity, toMicro } from "../sync/wallet-sync.js";
import { cid, fakePolymarket, makeHistory, tempDb, testHttp, WALLET } from "./helpers.js";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

function setup(fake) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  ensureWallet(t.db, WALLET, { now: 1 });
  return { ...t, api: createDataApi(testHttp(fake)) };
}

async function sync(env, at, opts = {}) {
  const now = () => at;
  const runId = startRun(env.db, { wallet: WALLET, now: at });
  const counters = newRunCounters();
  try {
    const res = await syncWalletActivity({ db: env.db, api: env.api, wallet: WALLET, runId, counters, now, pageLimit: 100, ...opts });
    finishRun(env.db, runId, { status: "ok", counters, now: at });
    return res;
  } catch (e) {
    finishRun(env.db, runId, { status: "error", counters, error: e.message, now: at });
    throw e;
  }
}

const count = db => db.query("SELECT COUNT(*) AS n FROM raw_activity").get().n;

describe("full re-walk", () => {
  const T0 = 1_800_000_000;
  // fullWalkMaxRows: 0 makes a 400-row stream behave like a large one.
  const large = { fullWalkMaxRows: 0 };

  test("a large stream uses the overlap window, and the periodic full re-walk picks up a back-dated row", async () => {
    const history = makeHistory({ n: 400, seed: 71 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env, T0, large);
    const last = history.at(-1);
    fake.history = history.concat([{ ...last, type: "TRADE", timestamp: last.timestamp - 7200, transaction_hash: "0x" + "7".repeat(64), __sq: 999999 }]);

    const windowed = await sync(env, T0 + 60, large);
    expect(windowed.activity.fullWalk).toBe(false);
    expect(windowed.activity.windowStart).toBeGreaterThan(1);
    expect(count(env.db)).toBe(history.length); // the window cannot see it

    const due = await sync(env, T0 + FULL_WALK_EVERY_SEC, large);
    expect(due.activity.fullWalk).toBe(true);
    expect(due.activity.windowStart).toBe(1);
    expect(due.activity.added).toBe(1);
    expect(count(env.db)).toBe(fake.history.length);

    // the interval restarts from the full re-walk
    const after = await sync(env, T0 + FULL_WALK_EVERY_SEC + 60, large);
    expect(after.activity.fullWalk).toBe(false);
  });

  test("fullWalk: true forces it, and a small stream always gets one", async () => {
    const history = makeHistory({ n: 300, seed: 72 });
    const env = setup(fakePolymarket({ history }));
    await sync(env, T0, large);
    expect((await sync(env, T0 + 1, { ...large, fullWalk: true })).activity.fullWalk).toBe(true);
    expect((await sync(env, T0 + 2)).activity.fullWalk).toBe(true);
  });
});

describe("shrink guard", () => {
  test("a change to display text only is accepted; the ledger fields did not change", async () => {
    const history = makeHistory({ n: 300, seed: 73 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env, 1_800_000_000);
    fake.history = history.map(r => ({ ...r, pseudonym: "Renamed-User" }));
    const res = await sync(env, 1_800_000_001);
    expect(res.activity.removed).toBeGreaterThan(0); // payloads were replaced
    expect(count(env.db)).toBe(history.length);
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE payload_json LIKE '%Renamed-User%'").get().n).toBe(history.length);
  });
});

describe("shrink guard formatting", () => {
  // Found by the quant audit: comparing raw-value hashes refused every sync after
  // a harmless change in how the API formats a value.
  test("the same rows in another format are not lost rows", async () => {
    const history = makeHistory({ n: 300, seed: 74 });
    const fake = fakePolymarket({ history });
    const env = setup(fake);
    await sync(env, 1_800_000_000);
    fake.history = history.map(r => ({
      ...r,
      ...("size" in r ? { size: r.size.toFixed(8) } : {}),
      ...("usdc_size" in r ? { usdc_size: String(r.usdc_size) } : {}),
      transaction_hash: r.transaction_hash.toUpperCase().replace("0X", "0x"),
    }));
    await sync(env, 1_800_000_001);
    expect(count(env.db)).toBe(history.length);
    // a real loss is still refused in the new format
    fake.history = fake.history.slice(0, -3);
    await expect(sync(env, 1_800_000_002)).rejects.toThrow(/Refusing to delete/);
  });
});

describe("numbers", () => {
  test("toMicro separates missing from malformed", () => {
    for (const missing of [undefined, null, "", "   "]) expect(toMicro(missing)).toEqual({ micro: null, exact: true });
    for (const bad of ["abc", "1,000", "0x10", "0xe1", 1e21, "1e21", "1e", true, {}, [1], NaN, Infinity]) {
      expect({ bad, ...toMicro(bad) }).toMatchObject({ micro: null, malformed: true });
    }
    expect(toMicro("2.5e-1")).toEqual({ micro: 250000, exact: true });
  });

  // Found by the quant audit: going through a float rounded exponent forms twice.
  test("exponent forms are converted on the digits, with one rounding", () => {
    expect(toMicro("4.9999995e-7")).toEqual({ micro: 0, exact: false });
    expect(toMicro(4.9999995e-7)).toEqual({ micro: 0, exact: false });
    expect(toMicro("0.49999995e-6")).toEqual({ micro: 0, exact: false });
    expect(toMicro("1.0000004999999e0")).toEqual({ micro: 1000000, exact: false });
    expect(toMicro("0.0000014999999999999e0")).toEqual({ micro: 1, exact: false });
    expect(toMicro("1234567890.1234565e0")).toEqual({ micro: 1234567890123457, exact: false });
    expect(toMicro("5e-7")).toEqual({ micro: 1, exact: false });
    expect(toMicro("1.5e3")).toEqual({ micro: 1500000000, exact: true });
    expect(toMicro("-2.5E-1")).toEqual({ micro: -250000, exact: true });
    expect(toMicro(".5e1")).toEqual({ micro: 5000000, exact: true });
    expect(Object.is(toMicro("-0").micro, 0)).toBe(true);
    for (const bad of ["1e999999999", "e5", ".e5", "1e5.5"]) expect(toMicro(bad).malformed).toBe(true);
  });

  test("text and index fields of the wrong type refuse the page; absent ones are NULL", () => {
    const row = over => ({ proxy_wallet: WALLET, timestamp: 1_750_000_000, type: "TRADE", size: 1, usdc_size: 0.5, price: 0.5, ...over });
    expect(() => normalizePage([row({ token_id: 2216 })], "activity")).toThrow(/token_id that is not text/);
    expect(() => normalizePage([row({ outcome_index: "0" })], "activity")).toThrow(/malformed outcome_index/);
    expect(() => normalizePage([row({ outcome_index: 0.5 })], "activity")).toThrow(/malformed outcome_index/);
    const ok = normalizePage([row({ token_id: "", outcome_index: null, side: undefined })], "activity")[0];
    expect([ok.token_id, ok.outcome_index, ok.side]).toEqual([null, null, null]);
    expect(normalizePage([row({ outcome_index: 999 })], "activity")[0].outcome_index).toBe(999);
  });

  test("a malformed price refuses the page; a missing one is NULL", () => {
    const row = over => ({ proxy_wallet: WALLET, timestamp: 1_750_000_000, type: "TRADE", size: 1, usdc_size: 0.5, price: 0.5, ...over });
    expect(() => normalizePage([row({ price: "0x10" })], "activity")).toThrow(/malformed price/);
    expect(() => normalizePage([row({ usdc_size: "1,000" })], "activity")).toThrow(/malformed usdc_size/);
    expect(normalizePage([row({ price: undefined })], "activity")[0].price).toBeNull();
    expect(normalizePage([row({ price: "0.25" })], "activity")[0].price).toBe(0.25);
  });
});

describe("payouts", () => {
  const base = { closed: true, umaResolutionStatus: "resolved" };
  const two = { ...base, outcomes: '["Yes","No"]' };

  test("only settlement vectors are payouts", () => {
    expect(resolvedPayouts({ ...two, outcomePrices: '["1","0"]' }).micro).toEqual([1_000_000, 0]);
    expect(resolvedPayouts({ ...two, outcomePrices: '["0","1"]' }).micro).toEqual([0, 1_000_000]);
    expect(resolvedPayouts({ ...two, outcomePrices: [0.5, 0.5] }).micro).toEqual([500_000, 500_000]);
    expect(resolvedPayouts({ ...base, outcomes: '["A","B","C"]', outcomePrices: '["0","1","0"]' }).micro).toEqual([0, 1_000_000, 0]);
    for (const prices of ['["0.999","0.001"]', '["0.75","0.25"]', '["1","1"]', '["0","0"]', '["1.0e0","0"]', '[" 1","0",""]', '[true,false]', '[null,"1"]']) {
      expect({ prices, payouts: resolvedPayouts({ ...two, outcomePrices: prices }) }).toEqual({ prices, payouts: null });
    }
    expect(resolvedPayouts({ ...base, outcomes: '["A","B","C"]', outcomePrices: '["0.5","0.5","0"]' })).toBeNull();
  });

  test("a market stored as final with a non-settlement vector is withdrawn and becomes refetchable", () => {
    const t = tempDb();
    cleanups.push(t.cleanup);
    const put = (id, prices) => {
      const raw = { ...two, conditionId: cid(id), outcomePrices: prices };
      t.db.query(`INSERT INTO markets (condition_id, metadata_status, payouts_json, final, raw_json, first_requested_at, fetched_at)
                  VALUES (?, 'ok', ?, 1, ?, 1, 500)`).run(cid(id), prices, JSON.stringify(raw));
      t.db.query(`INSERT INTO outcome_tokens (token_id, condition_id, outcome_index, payout_raw, payout_micro, fetched_at) VALUES (?, ?, 0, '0.9995', 999500, 1)`)
        .run(`tok${id}`, cid(id));
    };
    put(1, '["1","0"]');
    put(2, '["0.9995","0.0005"]');
    expect(demoteInvalidFinals(t.db)).toBe(1);
    const m = id => t.db.query("SELECT final, payouts_json, fetched_at FROM markets WHERE condition_id = ?").get(cid(id));
    expect(m(1)).toEqual({ final: 1, payouts_json: '["1","0"]', fetched_at: 500 });
    expect(m(2)).toEqual({ final: 0, payouts_json: null, fetched_at: 0 });
    expect(t.db.query("SELECT payout_raw, payout_micro FROM outcome_tokens WHERE token_id = 'tok2'").get()).toEqual({ payout_raw: null, payout_micro: null });
    expect(t.db.query("SELECT payout_micro FROM outcome_tokens WHERE token_id = 'tok1'").get().payout_micro).toBe(999500);
    expect(demoteInvalidFinals(t.db)).toBe(0);
  });
});

describe("runs", () => {
  test("a run whose process is gone is marked interrupted; a live one is left alone", () => {
    const t = tempDb();
    cleanups.push(t.cleanup);
    ensureWallet(t.db, WALLET, { now: 1 });
    const live = startRun(t.db, { wallet: WALLET, now: 10 });
    const dead = startRun(t.db, { wallet: WALLET, now: 11 });
    const legacy = startRun(t.db, { wallet: WALLET, now: 12 });
    // 2^22 is above the largest pid macOS and default Linux hand out
    t.db.query("UPDATE sync_runs SET detail_json = ? WHERE id = ?").run(JSON.stringify({ pid: 4_194_305 }), dead);
    t.db.query("UPDATE sync_runs SET detail_json = NULL WHERE id = ?").run(legacy);
    startRun(t.db, { wallet: WALLET, now: 13 });
    const status = id => t.db.query("SELECT status FROM sync_runs WHERE id = ?").get(id).status;
    expect([status(live), status(dead), status(legacy)]).toEqual(["running", "interrupted", "interrupted"]);
  });
});

describe("migrations", () => {
  test("two files with one number, or an applied file that is gone, are refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "research-mig-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "001_a.sql"), "CREATE TABLE a (x INTEGER);");
    writeFileSync(join(dir, "002_b.sql"), "CREATE TABLE b (x INTEGER);");
    const db = new Database(":memory:");
    migrate(db, { dir });
    writeFileSync(join(dir, "002_c.sql"), "CREATE TABLE c (x INTEGER);");
    expect(() => migrate(db, { dir })).toThrow(/share the number 2/);
    unlinkSync(join(dir, "002_c.sql"));
    unlinkSync(join(dir, "002_b.sql"));
    expect(() => migrate(db, { dir })).toThrow(/file is gone/);
  });
});

describe("http configuration", () => {
  test("values that would switch a limit off are refused", () => {
    for (const bad of [{ ratePerSec: 0 }, { ratePerSec: -1 }, { ratePerSec: NaN }, { burst: 0 }, { concurrency: 0 }, { maxRetries: -1 },
      { deadlineMs: 0 }, { maxResponseBytes: 0 }, { hostRates: { "x.example": { ratePerSec: -5 } } }]) {
      expect(() => createHttp(bad)).toThrow(RangeError);
    }
    expect(() => createHttp({ ratePerSec: 0.5, hostRates: { "x.example": { ratePerSec: 10, burst: 2 } } })).not.toThrow();
  });

  test("a redirect is an error that names the reason and is not retried", async () => {
    let calls = 0;
    const http = createHttp({ ratePerSec: 1000, fetch: async () => { calls++; return new Response(null, { status: 301, headers: { location: "https://elsewhere.example/" } }); } });
    await expect(http.getJson("https://data-api.polymarket.com/v2/x")).rejects.toThrow(/Redirects are not followed/);
    expect(calls).toBe(1);
  });

  test("an oversized body is refused without a Content-Length too", async () => {
    const chunk = new Uint8Array(1024).fill(120);
    const body = () => new ReadableStream({ pull(c) { c.enqueue(chunk); } }); // endless
    const http = createHttp({ ratePerSec: 1000, maxResponseBytes: 8192, maxRetries: 0, fetch: async () => new Response(body()) });
    await expect(http.getJson("https://data-api.polymarket.com/v2/x")).rejects.toThrow(/larger than 8192 bytes/);
  });
});
