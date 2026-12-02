// D-74: a failed engine cash check means a defect in our code. The wallet is
// grade D, no figure is shown, the failure is logged, and no earlier figure is
// served in its place.
import { afterEach, describe, expect, test } from "bun:test";
import { createDataApi } from "../sources/data-api.js";
import { ensureWallet } from "../sources/resolve.js";
import { computeAndStore, latestEngineRun, WITHHELD, WITHHELD_SYNC } from "../engine/store.js";
import { computeCompleteness } from "../sync/completeness.js";
import { runSync } from "../sync/pipeline.js";
import { insertFixture, loadFixtures } from "./engine-helpers.js";
import { fakePolymarket, makeHistory, makeMarkets, tempDb, testHttp, WALLET } from "./helpers.js";

const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

function setup() {
  const t = tempDb();
  cleanups.push(t.cleanup);
  ensureWallet(t.db, WALLET, { now: 1 });
  const fake = fakePolymarket({ markets: makeMarkets(10, { missing: [] }), history: makeHistory({ n: 100, seed: 91 }), userStats: { trades: 1 } });
  const http = testHttp(fake);
  return { db: t.db, http, api: createDataApi(http) };
}

// Runs the real engine, then breaks its identity result before it is stored.
const breakIdentity = change => (db, wallet, opts) => {
  const res = computeAndStore(db, wallet, opts);
  const output = { ...res.output, identity: { ...res.output.identity, ...change } };
  db.query("UPDATE engine_runs SET result_json = ? WHERE wallet = ?").run(JSON.stringify(output), wallet);
  return { ...res, output };
};
const brokenIdentities = [
  ["fails", { holds: false, n_failed: 1, failures: [{ identity: "I1", condition_id: "0xabc", left: 1, right: 2 }] }],
  ["is missing", { holds: undefined }],
  ["is not a boolean", { holds: "true" }],
];
const MONEY = /\$\d|_micro|Micro"/;

describe("a failed cash check", () => {
  for (const [name, change] of brokenIdentities) {
    test(`identity ${name}: grade D, nothing shown, logged`, async () => {
      const env = setup();
      const lines = [];
      const events = [];
      const res = await runSync({
        db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100,
        computeEngine: breakIdentity(change), log: m => lines.push(m), onProgress: p => events.push(p),
      });
      expect([res.completeness.grade, res.completeness.ceiling]).toEqual(["D", "D"]);
      const c = res.completeness.checks.find(x => x.id === "cash_flow_identity");
      expect([c.level, c.status]).toEqual(["D", "fail"]);
      expect(c.detail).toContain(WITHHELD);
      for (const id of ["inventory_explained", "balances_match_positions", "engine_data_gaps", "reconciliation_total"]) {
        const k = res.completeness.checks.find(x => x.id === id);
        expect([id, k.status]).toEqual([id, "not_evaluated"]);
        expect(k.detail).not.toMatch(MONEY);
      }
      const run = latestEngineRun(env.db, WALLET);
      expect([run.withheld, run.output]).toEqual([WITHHELD, null]);
      const ev = events.find(e => e.phase === "engine");
      expect(ev.withheld).toBe(WITHHELD);
      expect(JSON.stringify(ev)).not.toMatch(MONEY);
      expect(JSON.stringify(res.engine)).not.toMatch(MONEY);
      expect(lines.some(l => l.includes("cash check failed"))).toBe(true);
      const detail = JSON.parse(env.db.query("SELECT detail_json FROM sync_runs WHERE id = ?").get(res.runId).detail_json);
      expect(detail.engine.withheld).toBe(WITHHELD);
    });
  }

  test("an engine that does not finish is D too, and the previous figures are not served", async () => {
    const env = setup();
    const opts = { db: env.db, http: env.http, query: WALLET, pageLimit: 100 };
    await runSync({ ...opts, now: () => 1000 });
    expect(latestEngineRun(env.db, WALLET).output).not.toBeNull();
    const lines = [];
    const res = await runSync({ ...opts, now: () => 2000, log: m => lines.push(m), computeEngine: () => { throw new TypeError("boom"); } });
    expect(res.completeness.grade).toBe("D");
    expect(latestEngineRun(env.db, WALLET)).toBeNull();
    expect(lines.some(l => l.includes("engine did not finish"))).toBe(true);
  });

  test("a passing check withholds nothing", async () => {
    const env = setup();
    const res = await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    const c = res.completeness.checks.find(x => x.id === "cash_flow_identity");
    expect([c.level, c.status]).toEqual(["D", "pass"]);
    const run = latestEngineRun(env.db, WALLET);
    expect(run.withheld).toBeNull();
    expect(run.output.wallet).toBeDefined();
  });
});

// A wallet whose latest sync is unfinished, failed or graded D shows no figures (user decision, 2026-12-01).
describe("an unfinished sync hides the previous figures", () => {
  const opts = env => ({ db: env.db, http: env.http, query: WALLET, pageLimit: 100 });
  const shown = env => latestEngineRun(env.db, WALLET);

  test("a later sync that fails", async () => {
    const env = setup();
    const first = await runSync({ ...opts(env), now: () => 1000 });
    expect(shown(env).withheld).toBeNull();
    const err = await runSync({ ...opts(env), now: () => 2000, dataApi: { ...env.api, positionsPage: async () => { throw new Error("down"); } } }).catch(e => e);
    expect(err.message).toBe("down");
    expect([shown(env).withheld, shown(env).output]).toEqual([WITHHELD_SYNC, null]);
    const c = JSON.parse(env.db.query("SELECT checks_json FROM completeness WHERE sync_run_id = ?").get(err.runId).checks_json);
    expect(JSON.stringify(c)).not.toMatch(MONEY);
    // A completed sync shows them again.
    await runSync({ ...opts(env), now: () => 3000 });
    expect(shown(env).withheld).toBeNull();
    expect(first.engine.identityHolds).toBe(true);
  });

  test("a sync still running, or interrupted", async () => {
    for (const status of ["running", "interrupted"]) {
      const env = setup();
      await runSync({ ...opts(env), now: () => 1000 });
      env.db.query("INSERT INTO sync_runs (wallet, kind, started_at, status) VALUES (?, 'sync', 2000, ?)").run(WALLET, status);
      expect([status, shown(env).withheld, shown(env).output]).toEqual([status, WITHHELD_SYNC, null]);
    }
  });

  test("grade D on the latest record, and its engine checks carry no money", async () => {
    const env = setup();
    const res = await runSync({ ...opts(env), now: () => 1000 });
    env.db.query("UPDATE sync_state SET status = 'backfilling' WHERE wallet = ? AND stream = 'activity'").run(WALLET);
    const c = computeCompleteness(env.db, WALLET, { runId: res.runId, engine: { output: shown(env).output } });
    expect(c.grade).toBe("D");
    expect(JSON.stringify(c.checks)).not.toMatch(MONEY);
    expect([shown(env).withheld, shown(env).output]).toEqual([WITHHELD_SYNC, null]);
  });

  test("a failed cash check is named first, and no sync event or run record carries a figure", async () => {
    const env = setup();
    const events = [];
    const res = await runSync({ ...opts(env), now: () => 1000, onProgress: p => events.push(p) });
    expect(JSON.stringify(events.filter(e => e.phase === "engine"))).not.toMatch(MONEY);
    expect(JSON.stringify(res.engine)).not.toMatch(MONEY);
    breakIdentity({ holds: false })(env.db, WALLET, { runId: res.runId, asOf: 1000, now: 1000 });
    env.db.query("INSERT INTO sync_runs (wallet, kind, started_at, status) VALUES (?, 'sync', 2000, 'error')").run(WALLET);
    expect(shown(env).withheld).toBe(WITHHELD);
  });
});

// The alarm itself: any fixture, 3b or 3c, whose stored run would be withheld
// fails the suite. (Generated histories: engine-nulls.test.js asserts the same.)
describe("no fixture trips the cash check", () => {
  for (const fx of loadFixtures()) {
    test(fx.file, () => {
      const t = tempDb();
      cleanups.push(t.cleanup);
      insertFixture(t.db, fx.input);
      computeAndStore(t.db, fx.input.wallet, { runId: 1, asOf: fx.input.as_of, now: 1 });
      expect(latestEngineRun(t.db, fx.input.wallet).withheld).toBeNull();
    });
  }
});
