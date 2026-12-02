// Every fixture in research/engine/fixtures/ against the engine, with the
// matching rules of the fixtures README (engine-helpers.js matchExpected).
// A failure names the fixture, the key path, expected and actual.
import { describe, expect, test } from "bun:test";
import { runEngine } from "../engine/engine.js";
import { loadFixtures, matchExpected } from "./engine-helpers.js";

const fixtures = loadFixtures();

describe("engine fixtures", () => {
  test("the fixture directory is not empty", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(52);
  });

  for (const fx of fixtures) {
    test(fx.file, () => {
      const output = runEngine(structuredClone(fx.input));
      const mismatches = matchExpected(fx.expected, output);
      if (mismatches.length) throw new Error(`${fx.file}: ${mismatches.length} mismatch(es)\n  ${mismatches.join("\n  ")}`);
    });
  }
});

describe("fixture matcher", () => {
  test("follows the README rules", () => {
    expect(matchExpected({ a: null }, { a: 0 })).toHaveLength(1);
    expect(matchExpected({ a: null }, {})).toHaveLength(1);
    expect(matchExpected({ a: 0 }, { a: null })).toHaveLength(1);
    expect(matchExpected({ a: 1 }, { a: 1, b: 2 })).toHaveLength(0);
    expect(matchExpected({ flags: ["x", "y"] }, { flags: ["y", "x"] })).toHaveLength(0);
    expect(matchExpected({ flags: ["x"] }, { flags: ["x", "y"] })).toHaveLength(1);
    expect(matchExpected({ v: 0.5 }, { v: 0.5 + 5e-10 })).toHaveLength(0);
    expect(matchExpected({ v: 0.5 }, { v: 0.5 + 2e-9 })).toHaveLength(1);
    expect(matchExpected({ n: 5 }, { n: 5n })).toHaveLength(0);
    expect(matchExpected({ n: 5 }, { n: 5.0000001 })).toHaveLength(1);
    expect(matchExpected({ l: [] }, { l: [1] })).toHaveLength(1);
  });
});
