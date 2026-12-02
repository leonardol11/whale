// Quant Auditor: failing tests for Phase 2b disagreements. Each test states the
// behaviour the docs (D-23, D-24, QUANT_METHODOLOGY §1/§7) require; a failure is a finding.
// Written by the Quant Auditor against the pre-fix code; each failed before its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { createDataApi } from "../sources/data-api.js";
import { ensureWallet } from "../sources/resolve.js";
import { evaluateChecks, gradeFrom } from "../sync/completeness.js";
import { runSync } from "../sync/pipeline.js";
import { startRun } from "../sync/runs.js";
import { syncPositionsSnapshot } from "../sync/snapshot-sync.js";
import { cid, fakePolymarket, makeHistory, makeMarkets, makePosition, tempDb, testHttp, WALLET } from "./helpers.js";

const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

function setup(fakeOpts) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  ensureWallet(t.db, WALLET, { now: 1 });
  const fake = fakePolymarket(fakeOpts);
  const http = testHttp(fake);
  return { ...t, fake, http, api: createDataApi(http), run: () => startRun(t.db, { wallet: WALLET, now: 1 }) };
}
const status = (db, i) => db.query("SELECT status, tokens_detail FROM settlements WHERE condition_id = ?").get(cid(i));
// All activity on markets 1..10 so the settled set is known.
const history = seed => makeHistory({ n: 200, seed }).map(r => (r.condition_id
  ? { ...r, condition_id: cid(1 + (r.__sq % 10)), token_id: r.token_id && String(1000 + (1 + (r.__sq % 10)) * 2) } : r));

describe("settlements: identity of the winning token", () => {
  // makeMarkets: market 1 has clobTokenIds ["1002","1003"], outcomes ["Yes","No"], Gamma payout ["1","0"] (Yes won).
  test("v1_ctf rows that name the other token as the winner must not be 'agree'", async () => {
    const env = setup({ markets: makeMarkets(10, { missing: [] }), history: history(91) });
    env.fake.tokenRows = [
      { condition_id: cid(1), module: "v1_ctf", token_id: "1003", outcome: "No", outcome_index: 0, resolved: true, final_price: 1 },
      { condition_id: cid(1), module: "v1_ctf", token_id: "1002", outcome: "Yes", outcome_index: 1, resolved: true, final_price: 0 },
    ];
    await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    // /v2/tokens says token 1003 ("No") pays 1; Gamma says token 1002 ("Yes") pays 1.
    expect(status(env.db, 1).status).not.toBe("agree");
  });

  test("binary-module rows whose outcome labels are swapped must not be 'agree'", async () => {
    const env = setup({ markets: makeMarkets(10, { missing: [] }), history: history(92) });
    env.fake.tokenRows = [
      { condition_id: cid(1), module: "binary", token_id: "9990", outcome: "No", outcome_index: 0, resolved: true, final_price: 1 },
      { condition_id: cid(1), module: "binary", token_id: "9991", outcome: "Yes", outcome_index: 1, resolved: true, final_price: 0 },
    ];
    await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    expect(status(env.db, 1).status).not.toBe("agree");
  });
});

describe("settlements: a resolved price that contradicts Gamma is a conflict, not 'unconfirmed'", () => {
  test("one module agrees with Gamma, the other module contradicts it", async () => {
    const env = setup({ markets: makeMarkets(10, { missing: [] }), history: history(93) });
    env.fake.tokenRows = [
      { condition_id: cid(1), module: "v1_ctf", outcome_index: 0, resolved: true, final_price: 1 },
      { condition_id: cid(1), module: "v1_ctf", outcome_index: 1, resolved: true, final_price: 0 },
      { condition_id: cid(1), module: "binary", outcome_index: 0, resolved: true, final_price: 0 },
      { condition_id: cid(1), module: "binary", outcome_index: 1, resolved: true, final_price: 1 },
    ];
    await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    expect(status(env.db, 1).status).toBe("conflict"); // today: 'unconfirmed' ("modules disagree on outcome 0")
  });

  test("a resolved module contradicts Gamma while another module is not resolved yet", async () => {
    const env = setup({ markets: makeMarkets(10, { missing: [] }), history: history(94) });
    env.fake.tokenRows = [
      { condition_id: cid(1), module: "v1_ctf", outcome_index: 0, resolved: true, final_price: 0 },
      { condition_id: cid(1), module: "v1_ctf", outcome_index: 1, resolved: true, final_price: 1 },
      { condition_id: cid(1), module: "binary", outcome_index: 0, resolved: false, final_price: null },
      { condition_id: cid(1), module: "binary", outcome_index: 1, resolved: false, final_price: null },
    ];
    await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    expect(status(env.db, 1).status).toBe("conflict"); // today: 'unconfirmed' ("not resolved on /v2/tokens")
  });
});

describe("gradeFrom never gives more than the checks justify", () => {
  const c = (level, s) => ({ id: "x", level, status: s, detail: "" });
  test("an empty checks list gives no letter", () => {
    expect(gradeFrom([]).grade).toBeNull(); // today: { grade: "A", ceiling: "A" }
  });
  test("only info checks gives no letter", () => {
    expect(gradeFrom([c("info", "pass")]).grade).toBeNull(); // today: "A"
  });
  test("a status other than pass/fail/not_evaluated is not a pass", () => {
    expect(() => gradeFrom([c("D", "pass"), c("B", "error")])).toThrow(/unknown status/); // before the fix: "A"
    expect(gradeFrom([c("D", "pass"), c("B", "noted")]).grade).toBeNull();
  });
  test("a failed check with an unknown level is not ignored", () => {
    expect(() => gradeFrom([c("D", "pass"), c("b", "fail")])).toThrow(/unknown level/); // before the fix: ceiling "A"
  });
});

describe("completeness: a resolved market without a usable payout", () => {
  // Not fixed: whether this caps the wallet at B is a policy question for the user
  // (PROGRESS.md, open questions). Today the gap is shown as an info note only.
  test.todo("a resolved, closed market whose outcomePrices are not a settlement vector caps the ceiling below A", async () => {
    const markets = makeMarkets(10, { missing: [] }).map(m => (m.conditionId === cid(2) ? { ...m, outcomePrices: JSON.stringify(["0.9995", "0.0005"]) } : m));
    const env = setup({ markets, history: history(95), userStats: { trades: 1 } });
    const res = await runSync({ db: env.db, http: env.http, query: WALLET, now: () => 1000, pageLimit: 100 });
    const by = Object.fromEntries(res.completeness.checks.map(x => [x.id, x]));
    expect(by.closed_markets_settled.status).toBe("noted"); // the gap is seen ...
    expect(res.completeness.ceiling).not.toBe("A"); // ... but does not lower the ceiling (today: "A")
  });
});

describe("positions snapshot: rounding is reported", () => {
  test("a value with more than 6 decimals is counted as inexact, as activity rows are", async () => {
    const env = setup({ positions: [makePosition(1, { status: "OPEN", realized_pnl: "0.1234567", current_size: 888114218.5801204 })] });
    const res = await syncPositionsSnapshot({ db: env.db, api: env.api, wallet: WALLET, runId: env.run() });
    expect(JSON.stringify(res)).toMatch(/inexact/i); // today: silently rounded, no count anywhere
  });
});
