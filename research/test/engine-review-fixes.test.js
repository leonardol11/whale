// Fixes to the two engine defects the Quant Auditor found when comparing the
// engine with its independent replay (2026-12-01).
import { describe, expect, test } from "bun:test";
import { toMicro } from "../engine/decimal.js";
import { runEngine } from "../engine/engine.js";
import { ENGINE_VERSION } from "../engine/version.js";
import { parseKeepingNumberText } from "../engine/loader.js";
import { computeAndStore, latestEngineRun } from "../engine/store.js";
import { insertFixture, loadFixtures } from "./engine-helpers.js";
import { tempDb } from "./helpers.js";

describe("user-stats figures are read from their decimal text", () => {
  test("a figure with more digits than a double holds is converted exactly", () => {
    const json = '{"all_time_pnl":{"realized_pnl":888114218.580120501,"fees":-13801.72712,"deposits":null,"n":3,"e":1.5e3}}';
    const lossy = JSON.parse(json).all_time_pnl.realized_pnl;
    const kept = parseKeepingNumberText(json).all_time_pnl;
    expect(kept.realized_pnl).toBe("888114218.580120501");
    // Exact rounding of the text gives ...121; the double gives ...120.
    expect(toMicro(kept.realized_pnl, "half_up")).toEqual({ micro: 888114218580121n, exact: false });
    expect(toMicro(lossy, "half_up").micro).toBe(888114218580120n);
    expect(kept.fees).toBe("-13801.72712");
    expect(kept.deposits).toBeNull();
    expect(kept.e).toBe("1.5e3");
    expect(toMicro(kept.e, "exact").micro).toBe(1_500_000_000n);
  });

  test("digits inside strings are left alone, including after escaped quotes", () => {
    const json = '{"name":"a \\"12.5\\" b: -7","proxy_wallet":"0x12ab","v":-0.5,"list":[1,"2",3.25],"t":true}';
    expect(parseKeepingNumberText(json)).toEqual({ name: 'a "12.5" b: -7', proxy_wallet: "0x12ab", v: "-0.5", list: ["1", "2", "3.25"], t: true });
  });
});

describe("stored engine output", () => {
  test("one row per wallet, replaced on a new run, and read back as written", () => {
    const fx = loadFixtures().find(f => f.file.startsWith("44_"));
    const t = tempDb();
    try {
      insertFixture(t.db, fx.input);
      const first = computeAndStore(t.db, fx.input.wallet, { runId: 1, asOf: fx.input.as_of, now: 50 });
      const stored = latestEngineRun(t.db, fx.input.wallet);
      expect(stored).toMatchObject({ syncRunId: 1, engineVersion: ENGINE_VERSION, asOf: fx.input.as_of, rows: first.rows, computedAt: 50, current: true });
      expect(stored.output).toEqual(JSON.parse(JSON.stringify(first.output)));
      expect(stored.output.identity.holds).toBe(true);
      computeAndStore(t.db, fx.input.wallet, { runId: 1, asOf: fx.input.as_of + 1, now: 60 });
      expect(t.db.query("SELECT COUNT(*) AS n, MAX(computed_at) AS at FROM engine_runs").get()).toEqual({ n: 1, at: 60 });
      expect(latestEngineRun(t.db, "0x" + "9".repeat(40))).toBeNull();
    } finally {
      t.cleanup();
    }
  });
});

describe("reconciliation without a positions snapshot", () => {
  const all = loadFixtures();
  const noSnapshot = all.filter(f => f.input.positions_snapshot === null);

  test("no market is filed as engine_only when nothing is known about Polymarket's list", () => {
    expect(noSnapshot.length).toBeGreaterThan(10);
    for (const f of noSnapshot) {
      const t = runEngine(f.input).reconciliation.totals;
      expect([f.name, t.status]).toEqual([f.name, "not_evaluated"]);
      for (const term of ["engine_only", "engine_only_no_metadata", "not_comparable", "polymarket_only"]) {
        expect([f.name, term, t[term].n, t[term].markets]).toEqual([f.name, term, null, []]);
      }
      expect(t.comparable.n).toBeNull();
      expect(t.comparable.engine_micro).toBeNull();
      expect(t.polymarket_rows_micro).toBeNull();
      expect(t.comparable_market_check).toEqual({ status: "not_evaluated", gross_abs_diff_micro: null, limit_micro: null });
    }
  });

  test("with a snapshot the terms are evaluated", () => {
    const withSnapshot = all.filter(f => f.input.positions_snapshot !== null);
    expect(withSnapshot.length).toBeGreaterThan(0);
    for (const f of withSnapshot) expect(runEngine(f.input).reconciliation.totals.status).toBe("evaluated");
  });
});

// Found by the isolated blind check (2026-12-01): the market's status was payout_unknown while its episode said "settlement", result 0.
describe("an episode ends by settlement only when the held shares' payout can be read", () => {
  for (const f of loadFixtures()) {
    test(f.file, () => {
      for (const m of Object.values(runEngine(f.input).markets)) {
        const last = m.episodes?.at(-1);
        if (last?.ended_by === "settlement") expect(m.open_value_source).toBe("settlement");
        if (m.episodes && m.status === "payout_unknown") expect(last).toMatchObject({ closed_ts: null, ended_by: null });
      }
    });
  }
});

// Found by the isolated blind check (2026-12-01): rows outside every market were ignored by the completeness flag.
describe("net_pnl_complete is false when a row could not be counted", () => {
  const base = loadFixtures().find(f => f.file.startsWith("01_")).input;
  const cases = [
    ["an unattributed trade", { condition_id: null, token_id: null, usdc_size_micro: 900000000 }],
    ["an unmapped type naming no market", { type: "MIGRATION", side: null, condition_id: null, token_id: null }],
    ["a conversion of an event with no stored market", { type: "CONVERSION", side: null, token_id: null, condition_id: "0xother00", outcome_index: 999 }],
    ["a row without a wallet", { proxy_wallet: null }],
  ];
  test("the base history is complete", () => {
    expect(runEngine(structuredClone(base)).wallet.net_pnl_complete).toBe(true);
  });
  for (const [name, row] of cases) {
    test(name, () => {
      const input = structuredClone(base);
      input.activity.push({ ...input.activity[0], seq: 999, ...row });
      const w = runEngine(input).wallet;
      expect(w.net_pnl_complete).toBe(false);
      // Only the claim changes: the amount is the same as without the row.
      expect(w.net_pnl_micro).toBe(runEngine(structuredClone(base)).wallet.net_pnl_micro);
    });
  }
});
