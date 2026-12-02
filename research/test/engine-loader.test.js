// The loader builds from a research database the same input the fixtures give
// the engine directly: loader + engine must equal engine on the fixture input.
import { afterEach, describe, expect, test } from "bun:test";
import { runEngine } from "../engine/engine.js";
import { loadEngineInput } from "../engine/loader.js";
import { insertFixture, loadFixtures } from "./engine-helpers.js";
import { tempDb } from "./helpers.js";

const fixtures = loadFixtures();
const pick = prefix => fixtures.find(f => f.file.startsWith(prefix));
let cleanups = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

const withoutProvenance = o => ({ ...o, provenance: null });

describe("engine loader", () => {
  for (const prefix of ["28_", "32_", "44_", "47_"]) {
    test(`loader + engine equals engine on fixture ${prefix}`, () => {
      const fx = pick(prefix);
      const t = tempDb();
      cleanups.push(t.cleanup);
      insertFixture(t.db, fx.input);
      const changesBefore = t.db.query("SELECT total_changes() AS n").get().n;
      const loaded = loadEngineInput(t.db, fx.input.wallet, { asOf: fx.input.as_of });
      expect(t.db.query("SELECT total_changes() AS n").get().n).toBe(changesBefore); // read only
      expect(loaded.provenance.sync_run_id).toBe(1);
      const direct = runEngine(structuredClone(fx.input));
      const viaDb = runEngine(loaded);
      expect(withoutProvenance(viaDb)).toEqual(withoutProvenance(direct));
    });
  }

  test("rows of another proxy wallet and a NULL-wallet row in another feed are loaded but not applied", () => {
    const fx = pick("44_");
    const input = structuredClone(fx.input);
    const other = "0x00000000000000000000000000000000000000b2";
    input.activity.push({ seq: 99, ts: 1790990000, type: "TRADE", side: "BUY", condition_id: "0xc01", token_id: "101", outcome_index: 0,
      size_micro: 1000000, usdc_size_micro: 400000, price: 0.4, proxy_wallet: other, query_wallet: input.wallet });
    input.activity.push({ seq: 1, ts: 1790990000, type: "TRADE", side: "BUY", condition_id: "0xc01", token_id: "101", outcome_index: 0,
      size_micro: 1000000, usdc_size_micro: 400000, price: 0.4, proxy_wallet: null, query_wallet: other });
    const t = tempDb();
    cleanups.push(t.cleanup);
    insertFixture(t.db, input);
    const loaded = loadEngineInput(t.db, input.wallet, { asOf: input.as_of });
    expect(loaded.activity.length).toBe(fx.input.activity.length); // the other proxy's row and the other feed's NULL row are not loaded
    expect(withoutProvenance(runEngine(loaded))).toEqual(withoutProvenance(runEngine(structuredClone(fx.input))));
  });

  test("asOf is required and comes from the caller", () => {
    const t = tempDb();
    cleanups.push(t.cleanup);
    expect(() => loadEngineInput(t.db, "0x" + "a".repeat(40), {})).toThrow();
  });
});
