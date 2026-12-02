import { afterEach, describe, expect, test } from "bun:test";
import { createGamma } from "../sources/gamma.js";
import { ensureWallet } from "../sources/resolve.js";
import { parseGammaTime, resolvedPayouts, syncMarkets } from "../sync/market-sync.js";
import { startRun } from "../sync/runs.js";
import { cid, fakePolymarket, makeMarkets, tempDb, testHttp, WALLET } from "./helpers.js";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

function seedActivity(db, ids) {
  ensureWallet(db, WALLET, { now: 1 });
  const run = startRun(db, { wallet: WALLET, now: 1 });
  const ins = db.query(`INSERT INTO raw_activity (query_wallet, stream, seq, ts, type, condition_id, row_hash, dup_ordinal, payload_json, sync_run_id, fetched_at)
                        VALUES (?, 'activity', ?, ?, 'TRADE', ?, ?, 0, '{}', ?, 1)`);
  ids.forEach((id, i) => ins.run(WALLET, i, 100 + i, id, `h${i}`, run));
}

function setup(markets) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  const fake = fakePolymarket({ markets });
  return { ...t, fake, gamma: createGamma(testHttp(fake)) };
}

describe("market sync", () => {
  test("batches of at most 40, both closed=true and closed=false, missing markets recorded", async () => {
    const env = setup(makeMarkets(90, { missing: [29, 30, 88] }));
    const ids = Array.from({ length: 90 }, (_, i) => cid(i + 1));
    seedActivity(env.db, ids);
    let t = 1000;
    const res = await syncMarkets({ db: env.db, gamma: env.gamma, now: () => t });
    const calls = env.fake.requests.filter(r => r.startsWith("/markets"));
    expect(calls.length).toBe(6); // 3 batches x (closed=true, closed=false)
    for (const c of calls) {
      const q = new URLSearchParams(c.split("?")[1]);
      expect(q.getAll("condition_ids").length).toBeLessThanOrEqual(40);
      expect(q.get("include_tag")).toBe("true");
    }
    expect(calls.filter(c => c.includes("closed=true")).length).toBe(3);
    expect(calls.filter(c => c.includes("closed=false")).length).toBe(3);
    expect(res.requested).toBe(90);
    expect(res.missing).toBe(3);
    expect(env.db.query("SELECT COUNT(*) AS n FROM markets").get().n).toBe(90);
    const missing = env.db.query("SELECT * FROM markets WHERE metadata_status = 'missing' ORDER BY condition_id").all();
    expect(missing.map(m => m.condition_id)).toEqual([cid(29), cid(30), cid(88)]);
    // unknown stays NULL, not 0/false
    expect(missing[0].closed).toBeNull();
    expect(missing[0].final).toBe(0);
  });

  test("payouts only for closed and resolved markets; final markets are never refetched, others after the TTL", async () => {
    const env = setup(makeMarkets(30));
    seedActivity(env.db, Array.from({ length: 30 }, (_, i) => cid(i + 1)));
    let t = 1000;
    await syncMarkets({ db: env.db, gamma: env.gamma, now: () => t, ttlSec: 100 });
    const m = id => env.db.query("SELECT * FROM markets WHERE condition_id = ?").get(cid(id));
    const tok = id => env.db.query("SELECT * FROM outcome_tokens WHERE condition_id = ? ORDER BY outcome_index").all(cid(id));
    expect(m(1).final).toBe(1);
    expect(JSON.parse(m(1).payouts_json)).toEqual(["1", "0"]);
    expect(tok(1).map(x => x.payout_micro)).toEqual([1_000_000, 0]);
    expect(tok(5).map(x => x.payout_micro)).toEqual([500_000, 500_000]);
    // open market: payout unknown
    expect(m(3).final).toBe(0);
    expect(m(3).payouts_json).toBeNull();
    expect(tok(3).map(x => x.payout_micro)).toEqual([null, null]);
    // closed but resolution only proposed: not final, payout unknown
    expect(m(7).closed).toBe(1);
    expect(m(7).final).toBe(0);
    expect(tok(7).map(x => x.payout_raw)).toEqual([null, null]);
    expect(m(1).closed_at).toBe(parseGammaTime("2025-07-01T10:00:00Z"));

    env.fake.requests.length = 0;
    const again = await syncMarkets({ db: env.db, gamma: env.gamma, now: () => t + 50, ttlSec: 100 });
    expect(again.requested).toBe(0);
    expect(env.fake.requests.length).toBe(0);

    const later = await syncMarkets({ db: env.db, gamma: env.gamma, now: () => t + 500, ttlSec: 100 });
    const finals = env.db.query("SELECT COUNT(*) AS n FROM markets WHERE final = 1").get().n;
    expect(later.requested).toBe(30 - finals);
    const asked = env.fake.requests.flatMap(r => new URLSearchParams(r.split("?")[1]).getAll("condition_ids"));
    expect(asked).not.toContain(cid(1));
    expect(asked).toContain(cid(3));
  });

  test("resolvedPayouts rejects invalid or unresolved price vectors", () => {
    const base = { closed: true, umaResolutionStatus: "resolved", outcomes: '["A","B"]' };
    expect(resolvedPayouts({ ...base, outcomePrices: '["0.5","0.5"]' }).micro).toEqual([500000, 500000]);
    expect(resolvedPayouts({ ...base, outcomePrices: '["0.6","0.5"]' })).toBeNull();
    expect(resolvedPayouts({ ...base, outcomePrices: '["x","1"]' })).toBeNull();
    expect(resolvedPayouts({ ...base, outcomePrices: '["1"]' })).toBeNull();
    expect(resolvedPayouts({ ...base, closed: false, outcomePrices: '["1","0"]' })).toBeNull();
    expect(resolvedPayouts({ ...base, umaResolutionStatus: "disputed", outcomePrices: '["1","0"]' })).toBeNull();
  });

  test("parseGammaTime handles both Gamma formats and returns null otherwise", () => {
    expect(parseGammaTime("2026-06-30 17:04:13+00")).toBe(Date.UTC(2026, 5, 30, 17, 4, 13) / 1000);
    expect(parseGammaTime("2026-07-06T10:00:00Z")).toBe(Date.UTC(2026, 6, 6, 10) / 1000);
    expect(parseGammaTime(null)).toBeNull();
    expect(parseGammaTime("soon")).toBeNull();
  });
});
