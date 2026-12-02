// Phase 2b: positions and user-stats snapshots, settlements, completeness, status.
import { afterEach, describe, expect, test } from "bun:test";
import { ENGINE_VERSION } from "../engine/version.js";
import { createDataApi } from "../sources/data-api.js";
import { ensureWallet } from "../sources/resolve.js";
import { computeCompleteness, evaluateChecks, gradeFrom } from "../sync/completeness.js";
import { runSync } from "../sync/pipeline.js";
import { startRun } from "../sync/runs.js";
import { syncSettlements, tokensPayouts } from "../sync/settlement-sync.js";
import { syncPositionsSnapshot, syncUserStatsSnapshot } from "../sync/snapshot-sync.js";
import { walletStatus } from "../sync/status.js";
import { cid, fakePolymarket, makeHistory, makeMarkets, makePosition, tempDb, testHttp, WALLET } from "./helpers.js";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

function setup(fakeOpts) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  ensureWallet(t.db, WALLET, { now: 1 });
  const fake = fakePolymarket(fakeOpts);
  const http = testHttp(fake);
  return { ...t, fake, http, api: createDataApi(http), run: () => startRun(t.db, { wallet: WALLET, now: 1 }) };
}

const positions = () => [
  makePosition(1, { status: "OPEN", current_size: 12.5, realized_pnl: 0 }),
  makePosition(2, { status: "REDEEMABLE", redeemable: true, current_size: 3 }),
  ...[3, 4, 5, 6, 7].map(i => makePosition(i)),
  makePosition(8, { status: "REDEEMABLE_LOST", current_size: 40, realized_pnl: -0.25 }),
];

describe("positions snapshot", () => {
  test("walks the three lists page by page and stores every row as received", async () => {
    const env = setup({ positions: positions() });
    const res = await syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run(), pageLimit: 2, now: () => 50 });
    expect(res).toMatchObject({ rows: 8, duplicateKeys: 0, lists: { current: { rows: 2, pages: 1 }, closed: { rows: 5, pages: 3 }, redeemable_lost: { rows: 1, pages: 1 } } });
    const calls = env.fake.requests.filter(r => r.startsWith("/v2/positions")).map(r => new URLSearchParams(r.split("?")[1]));
    expect(calls.filter(q => q.get("status") === null).every(q => q.get("include_archived") === "true")).toBe(true);
    expect(new Set(calls.map(q => q.get("status")))).toEqual(new Set([null, "CLOSED", "REDEEMABLE_LOST"]));
    const rows = env.db.query("SELECT * FROM raw_positions ORDER BY list, seq").all();
    expect(rows.length).toBe(8);
    const open = rows.find(r => r.token_id === "1001");
    expect(open).toMatchObject({ list: "current", status: "OPEN", current_size_micro: 12_500_000, realized_pnl_micro: 0, redeemable: 0, proxy_wallet: WALLET });
    expect(rows.find(r => r.token_id === "1008")).toMatchObject({ list: "redeemable_lost", realized_pnl_micro: -250_000 });
    expect(JSON.parse(open.payload_json)).toEqual(positions()[0]);
    expect(env.db.query("SELECT kind, rows, started_at, completed_at FROM snapshots").all()).toEqual([{ kind: "positions", rows: 8, started_at: 50, completed_at: 50 }]);
  });

  test("absent fields are NULL, never 0; a field of the wrong type refuses the snapshot", async () => {
    const bare = makePosition(1, { status: "OPEN" });
    delete bare.current_size;
    delete bare.realized_pnl;
    delete bare.redeemable;
    const env = setup({ positions: [bare] });
    await syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() });
    expect(env.db.query("SELECT current_size_micro, realized_pnl_micro, redeemable FROM raw_positions").get())
      .toEqual({ current_size_micro: null, realized_pnl_micro: null, redeemable: null });
    for (const bad of [{ current_size: "1,000" }, { token_id: 1001 }, { redeemable: "yes" }]) {
      env.fake.positions = [makePosition(1, { status: "OPEN", ...bad })];
      await expect(syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() })).rejects.toThrow(/Nothing from this snapshot was stored/);
    }
  });

  test("a new snapshot replaces the old one; a failed walk leaves the old one intact", async () => {
    const env = setup({ positions: positions() });
    await syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() });
    env.fake.positions = positions().slice(0, 3);
    env.fake.fault = u => (u.searchParams.get("status") === "CLOSED" ? new Response("{}", { status: 400 }) : null);
    await expect(syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() })).rejects.toThrow();
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_positions").get().n).toBe(8);
    env.fake.fault = null;
    await syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() });
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_positions").get().n).toBe(3);
    expect(env.db.query("SELECT COUNT(*) AS n FROM snapshots").get().n).toBe(1);
  });

  test("a key seen in two lists is counted and both rows are kept; a repeated cursor stops the walk", async () => {
    const env = setup({ positions: [makePosition(1, { status: "REDEEMABLE" }), makePosition(1, { status: "REDEEMABLE_LOST" })] });
    const res = await syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() });
    expect(res).toMatchObject({ rows: 2, duplicateKeys: 1 });
    const page = () => new Response(JSON.stringify({ data: [makePosition(1)], pagination: { has_more: true, next_cursor: "same" } }));
    let n = 0;
    env.fake.fault = u => (u.pathname === "/v2/positions" && ++n < 50 ? page() : null);
    await expect(syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() })).rejects.toThrow(/already issued/);
    expect(n).toBeLessThan(5);
  });
});

describe("user stats snapshot", () => {
  test("stored verbatim, with nulls kept; no stats removes the old snapshot", async () => {
    const stats = { proxy_wallet: WALLET, trades: 841, all_time_pnl: { realized_pnl: 157598.180708, deposits: null, fees_paid: -13801.72712 } };
    const env = setup({ userStats: stats });
    expect(await syncUserStatsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() })).toMatchObject({ available: true });
    expect(JSON.parse(env.db.query("SELECT payload_json FROM raw_user_stats").get().payload_json)).toEqual(stats);
    env.fake.userStats = null;
    expect(await syncUserStatsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() })).toEqual({ snapshotId: null, available: false });
    expect(env.db.query("SELECT COUNT(*) AS n FROM raw_user_stats").get().n).toBe(0);
  });
});

describe("settlements", () => {
  const tok = (i, price, over = {}) => ({ condition_id: "c", outcome_index: i, resolved: true, final_price: price, module: "v1_ctf", ...over });

  test("tokensPayouts needs every module resolved and in agreement", () => {
    expect(tokensPayouts([tok(0, 1), tok(1, 0)], 2)).toEqual({ micro: [1_000_000, 0] });
    expect(tokensPayouts([tok(0, 0.5), tok(1, 0.5), tok(0, 0.5, { module: "binary" }), tok(1, 0.5, { module: "binary" })], 2)).toEqual({ micro: [500_000, 500_000] });
    expect(tokensPayouts([], 2).reason).toMatch(/no rows/);
    expect(tokensPayouts([tok(0, 1), tok(1, null, { resolved: false })], 2).reason).toMatch(/not resolved/);
    expect(tokensPayouts([tok(0, 1), tok(1, 0), tok(0, 0, { module: "binary" })], 2).reason).toMatch(/modules disagree/);
    expect(tokensPayouts([tok(0, 1)], 2).reason).toMatch(/no token row for outcome 1/);
    expect(tokensPayouts([tok(0, 1), tok(1, 0), tok(2, 0)], 2).reason).toMatch(/more outcomes/);
    expect(tokensPayouts([tok(0, "x"), tok(1, 0)], 2).reason).toMatch(/final_price/);
  });

  async function synced(markets) {
    const env = setup({ markets, history: makeHistory({ n: 200, seed: 81 }) });
    await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    return env;
  }
  const settlement = (db, i) => db.query("SELECT status, kind, payouts_json, tokens_payouts_json, tokens_detail FROM settlements WHERE condition_id = ?").get(cid(i));

  test("final markets are checked in batches of 10 ids and agree with /v2/tokens", async () => {
    const env = await synced(makeMarkets(30));
    const finals = env.db.query("SELECT COUNT(*) AS n FROM markets WHERE final = 1").get().n;
    expect(finals).toBeGreaterThan(10);
    expect(env.db.query("SELECT status, COUNT(*) AS n FROM settlements GROUP BY status").all()).toEqual([{ status: "agree", n: finals }]);
    const calls = env.fake.requests.filter(r => r.startsWith("/v2/tokens")).map(r => new URLSearchParams(r.split("?")[1]).getAll("condition"));
    expect(calls.length).toBe(Math.ceil(finals / 10));
    for (const c of calls) {
      expect(c.length).toBe(1);
      expect(c[0].split(",").length).toBeLessThanOrEqual(10);
    }
    expect(settlement(env.db, 1)).toEqual({ status: "agree", kind: "binary", payouts_json: '["1","0"]', tokens_payouts_json: "[1000000,0]", tokens_detail: null });
    expect(settlement(env.db, 5).kind).toBe("split");
    expect(settlement(env.db, 3)).toBeNull(); // open market: no settlement
  });

  test("a disagreement is a conflict with both vectors kept; an unresolved token is unconfirmed and rechecked later", async () => {
    const markets = makeMarkets(10, { missing: [] });
    const env = setup({ markets, history: makeHistory({ n: 200, seed: 82 }) });
    const rows = (i, prices, resolved = true) => prices.map((p, k) => ({ condition_id: cid(i), outcome_index: k, resolved, final_price: resolved ? p : null }));
    env.fake.tokenRows = [...rows(1, [0, 1]), ...rows(2, [1, 0], false), ...rows(4, [1, 0])];
    await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    expect(settlement(env.db, 1)).toMatchObject({ status: "conflict", payouts_json: '["1","0"]', tokens_payouts_json: "[0,1000000]" });
    expect(settlement(env.db, 2)).toMatchObject({ status: "unconfirmed", tokens_payouts_json: null, tokens_detail: "not resolved on /v2/tokens" });
    expect(settlement(env.db, 4).status).toBe("agree");
    expect(settlement(env.db, 8)).toMatchObject({ status: "unconfirmed", tokens_detail: "no rows from /v2/tokens" });

    // agreed rows are never asked for again; the others only after the recheck interval
    env.fake.tokenRows = [...rows(1, [1, 0]), ...rows(2, [1, 0]), ...rows(4, [0, 1])];
    env.fake.requests.length = 0;
    const soon = await syncSettlements({ db: env.db, api: env.api, now: () => 1100 });
    expect(soon.checked).toBe(0);
    expect(env.fake.requests.length).toBe(0);
    const later = await syncSettlements({ db: env.db, api: env.api, now: () => 1000 + 7 * 3600 });
    expect(later.checked).toBeGreaterThan(0);
    expect(settlement(env.db, 1).status).toBe("agree");
    expect(settlement(env.db, 2).status).toBe("agree");
    expect(settlement(env.db, 4).status).toBe("agree"); // not re-asked, so the changed fake row is never seen
    const asked = env.fake.requests.flatMap(r => new URLSearchParams(r.split("?")[1]).get("condition").split(","));
    expect(asked).not.toContain(cid(4));
  });

  test("a market that stops being final loses its settlement", async () => {
    const env = await synced(makeMarkets(10, { missing: [] }));
    expect(settlement(env.db, 1)).not.toBeNull();
    env.db.query("UPDATE markets SET final = 0 WHERE condition_id = ?").run(cid(1));
    const res = await syncSettlements({ db: env.db, api: env.api, now: () => 1001 });
    expect(res.removed).toBe(1);
    expect(settlement(env.db, 1)).toBeNull();
  });
});

describe("completeness", () => {
  const lvl = (level, status) => ({ id: "x", level, status, detail: "" });

  test("gradeFrom: D at once, otherwise no letter while a check is not evaluated", () => {
    expect(gradeFrom([lvl("D", "pass"), lvl("B", "pass"), lvl("C", "pass"), lvl("A", "pass")])).toEqual({ grade: "A", ceiling: "A" });
    expect(gradeFrom([lvl("D", "pass"), lvl("A", "not_evaluated")])).toEqual({ grade: null, ceiling: "A" });
    expect(gradeFrom([lvl("B", "fail"), lvl("A", "not_evaluated")])).toEqual({ grade: null, ceiling: "B" });
    expect(gradeFrom([lvl("B", "fail"), lvl("C", "fail"), lvl("A", "pass")])).toEqual({ grade: "C", ceiling: "C" });
    expect(gradeFrom([lvl("D", "fail"), lvl("C", "not_evaluated")])).toEqual({ grade: "D", ceiling: "D" });
    expect(gradeFrom([lvl("A", "fail")])).toEqual({ grade: "B", ceiling: "B" });
    expect(gradeFrom([lvl("info", "noted"), lvl("D", "pass")])).toEqual({ grade: "A", ceiling: "A" });
  });

  test("a full sync runs the engine and grades from its checks; without the engine those checks are not evaluated", async () => {
    const env = setup({ markets: makeMarkets(30), history: makeHistory({ n: 300, seed: 83 }), positions: positions(), userStats: { trades: 3 } });
    const res = await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    const by = Object.fromEntries(res.completeness.checks.map(c => [c.id, c]));
    for (const id of ["activity_backfilled", "activity_sync_clean", "positions_snapshot", "user_stats_snapshot", "settlements_confirmed", "activity_types_mapped"]) {
      expect({ id, status: by[id].status }).toEqual({ id, status: "pass" });
    }
    const engineIds = ["inventory_explained", "balances_match_positions", "engine_data_gaps", "cash_flow_identity", "reconciliation_total"];
    // The engine ran inside the sync: its output is stored and its identity holds.
    expect(res.engine).toMatchObject({ identityHolds: true });
    expect(env.db.query("SELECT sync_run_id, engine_version FROM engine_runs WHERE wallet = ?").get(WALLET)).toEqual({ sync_run_id: res.runId, engine_version: ENGINE_VERSION });
    expect(by.cash_flow_identity.status).toBe("pass");
    expect(by.inventory_explained.status).not.toBe("not_evaluated");
    // The random history sells shares it never bought, so the engine caps the wallet at C.
    expect(by.inventory_explained.status).toBe("fail");
    expect(res.completeness.ceiling).toBe("C");
    // Without the engine's output the same checks are not evaluated and there is no letter.
    const bare = evaluateChecks(env.db, WALLET, { runId: res.runId });
    for (const id of engineIds) expect({ id, status: bare.find(c => c.id === id).status }).toEqual({ id, status: "not_evaluated" });
    expect(gradeFrom(bare).grade).toBeNull();
    // An engine failure is a failed identity check, never a pass.
    const failed = evaluateChecks(env.db, WALLET, { runId: res.runId, engine: { error: "TypeError: boom" } });
    expect(failed.find(c => c.id === "cash_flow_identity")).toMatchObject({ status: "fail" });
    // makeMarkets leaves two markets without metadata; if the history touches them the non-engine ceiling is B
    const missing = by.market_metadata;
    expect(gradeFrom(bare).ceiling).toBe(missing.status === "fail" || by.token_mapping.status === "fail" ? "B" : "A");
    expect(missing.count + 0).toBe(env.db.query(`SELECT COUNT(DISTINCT a.condition_id) AS n FROM raw_activity a LEFT JOIN markets m ON m.condition_id = a.condition_id
                                                 WHERE a.condition_id IS NOT NULL AND (m.condition_id IS NULL OR m.metadata_status != 'ok')`).get().n);
    // trades with missing fields are counted, not graded
    expect(by.trade_fields_present.nullSize).toBe(env.db.query("SELECT COUNT(*) AS n FROM raw_activity WHERE type = 'TRADE' AND size_micro IS NULL").get().n);
    expect(by.single_wallet_feed.status).toBe("noted");
    expect(env.db.query("SELECT grade, ceiling FROM completeness WHERE sync_run_id = ?").get(res.runId)).toEqual({ grade: res.completeness.grade, ceiling: res.completeness.ceiling });
  });

  test("an unfinished sync is grade D and is recorded even though the run failed", async () => {
    const env = setup({ markets: makeMarkets(30), history: makeHistory({ n: 500, seed: 84 }) });
    let n = 0;
    env.fake.fault = u => (u.pathname === "/v2/activity" && ++n > 2 ? new Response("{}", { status: 400 }) : null);
    const err = await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    const row = env.db.query("SELECT grade, checks_json FROM completeness WHERE sync_run_id = ?").get(err.runId);
    expect(row.grade).toBe("D");
    const failed = JSON.parse(row.checks_json).filter(c => c.status === "fail").map(c => c.id);
    expect(failed).toContain("activity_backfilled");
    expect(failed).toContain("positions_snapshot");
    expect(env.db.query("SELECT status FROM sync_runs WHERE id = ?").get(err.runId).status).toBe("error");
  });

  test("specific gaps lower the ceiling: no totals, a settlement conflict, an unmapped type, a stale snapshot", async () => {
    const markets = makeMarkets(10, { missing: [] });
    const env = setup({ markets, history: makeHistory({ n: 200, seed: 85 }).map(r => (r.condition_id ? { ...r, condition_id: cid(1 + (r.__sq % 10)), token_id: r.token_id && String(1000 + (1 + (r.__sq % 10)) * 2) } : r)), userStats: { trades: 1 } });
    const first = await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    // The checks that do not need the engine, graded on their own.
    const ceiling = () => gradeFrom(evaluateChecks(env.db, WALLET, { runId: first.runId })).ceiling;
    expect(ceiling()).toBe("A");

    env.db.query("DELETE FROM snapshots WHERE kind = 'user_stats'").run();
    expect(ceiling()).toBe("B");
    env.db.query("UPDATE settlements SET status = 'conflict' WHERE condition_id = ?").run(cid(1));
    expect(evaluateChecks(env.db, WALLET, { runId: first.runId }).find(c => c.id === "settlements_confirmed")).toMatchObject({ status: "fail", conflict: 1 });
    env.db.query("UPDATE raw_activity SET type = 'MIGRATION' WHERE id = (SELECT MIN(id) FROM raw_activity)").run();
    expect(ceiling()).toBe("C");
    // a positions snapshot from another run than the one being graded is a D
    expect(gradeFrom(evaluateChecks(env.db, WALLET, { runId: first.runId + 1 }))).toEqual({ grade: "D", ceiling: "D" });
    expect(computeCompleteness(env.db, WALLET, { runId: first.runId, now: () => 5 }).ceiling).toBe("C");
  });
});

describe("status", () => {
  test("an unknown wallet, then the stored state after a sync", async () => {
    const env = setup({ markets: makeMarkets(30), history: makeHistory({ n: 300, seed: 86 }), positions: positions(), userStats: { trades: 3 } });
    expect(walletStatus(env.db, "0x" + "9".repeat(40))).toEqual({ wallet: "0x" + "9".repeat(40), known: false });
    const res = await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    const st = walletStatus(env.db, WALLET);
    expect(st).toMatchObject({
      wallet: WALLET, known: true, lastRun: { id: res.runId, status: "ok" },
      snapshots: { positions: { rows: 8, runId: res.runId }, user_stats: { rows: 1 } },
      completeness: { runId: res.runId, grade: null },
    });
    expect(st.streams.map(s => [s.stream, s.status, s.resumable])).toEqual([["activity", "complete", false], ["activity_tip", "complete", false]]);
    expect(st.markets.conditions).toBe(st.markets.ok + st.markets.missing + st.markets.unfetched);
    expect(st.settlements.agree).toBe(st.markets.final);
    expect(() => JSON.stringify(st)).not.toThrow();
  });
});

describe("expectWallet", () => {
  test("an owner address is refused before anything is synced when the caller expects that address", async () => {
    const owner = "0x" + "7".repeat(40);
    const env = setup({ markets: makeMarkets(5), history: makeHistory({ n: 20, seed: 87 }), profiles: [{ proxyWallet: WALLET, owner, name: "someone" }] });
    const err = await runSync({ db: env.db, http: env.http, query: owner, expectWallet: owner, now: () => 1000 }).catch(e => e);
    expect(err.name).toBe("WalletMismatchError");
    expect(err.tradingWallet).toBe(WALLET);
    expect(env.db.query("SELECT COUNT(*) AS n FROM sync_runs").get().n).toBe(0);
    expect(env.fake.requests.some(r => r.startsWith("/v2/activity"))).toBe(false);
    // The trading wallet itself still syncs.
    const ok = await runSync({ db: env.db, http: env.http, query: WALLET, expectWallet: WALLET, now: () => 1000 });
    expect(ok.wallet).toBe(WALLET);
  });
});
