import { test, expect } from "bun:test";
import { createRiskGuard } from "./risk.js";

const cfg = { maxOpenPositions: 3, maxTotalExposureUsd: 100, maxDailyLossUsd: 50, maxOrdersPerHour: 5, maxPerMarketUsd: 40, cooldownMs: 1000 };
const ok = (g, over = {}) => g.check({ usd: 10, conditionId: "m1", now: 0, ...over });

test("a clean order passes", () => {
  expect(ok(createRiskGuard(cfg)).ok).toBe(true);
});

test("invalid sizes are refused", () => {
  const g = createRiskGuard(cfg);
  for (const usd of [0, -5, NaN, Infinity, undefined]) expect(ok(g, { usd }).ok).toBe(false);
});

test("missing market id is refused", () => {
  expect(ok(createRiskGuard(cfg), { conditionId: "" }).ok).toBe(false);
});

test("open position count is capped", () => {
  const g = createRiskGuard(cfg);
  for (let i = 0; i < 3; i++) g.recordOpen({ usd: 5, conditionId: "m" + i, now: 0 });
  expect(ok(g, { conditionId: "mX" }).reason).toContain("open positions");
});

test("total exposure is capped", () => {
  const g = createRiskGuard(cfg);
  g.recordOpen({ usd: 95, conditionId: "a", now: 0 });
  expect(ok(g, { usd: 10, conditionId: "b" }).reason).toContain("exposure");
});

test("per-market exposure is capped", () => {
  const g = createRiskGuard({ ...cfg, cooldownMs: 0 });
  g.recordOpen({ usd: 35, conditionId: "m1", now: 0 });
  expect(ok(g, { usd: 10, conditionId: "m1", now: 10 }).reason).toContain("market exposure");
});

test("same market is on cooldown so one whale's fills are not copied N times", () => {
  const g = createRiskGuard(cfg);
  g.recordOpen({ usd: 5, conditionId: "m1", now: 0 });
  expect(ok(g, { conditionId: "m1", now: 500 }).reason).toContain("cooldown");
  expect(ok(g, { conditionId: "m1", now: 1500 }).ok).toBe(true);
});

test("hourly order rate is capped and then recovers", () => {
  const g = createRiskGuard({ ...cfg, cooldownMs: 0, maxPerMarketUsd: 1e9, maxTotalExposureUsd: 1e9, maxOpenPositions: 1e9 });
  for (let i = 0; i < 5; i++) g.recordOpen({ usd: 1, conditionId: "m" + i, now: 0 });
  expect(ok(g, { conditionId: "z", now: 1000 }).reason).toContain("orders/hour");
  expect(ok(g, { conditionId: "z", now: 3_600_001 }).ok).toBe(true);
});

test("daily loss limit halts trading", () => {
  const g = createRiskGuard(cfg);
  g.recordOpen({ usd: 60, conditionId: "m1", now: 0 });
  g.recordClose({ costUsd: 60, proceedsUsd: 5, conditionId: "m1" });   // -55, past the 50 limit
  expect(g.state.halted).toBe("daily loss limit reached");
  expect(ok(g, { conditionId: "m9" }).reason).toContain("halted");
});

test("profit does not trip the loss limit", () => {
  const g = createRiskGuard(cfg);
  g.recordOpen({ usd: 20, conditionId: "m1", now: 0 });
  g.recordClose({ costUsd: 20, proceedsUsd: 90, conditionId: "m1" });
  expect(g.state.halted).toBe(null);
  expect(g.state.realisedTodayUsd).toBe(70);
});

test("manual halt blocks everything until resumed", () => {
  const g = createRiskGuard(cfg);
  g.halt("kill switch");
  expect(ok(g).reason).toContain("kill switch");
  g.resume();
  expect(ok(g).ok).toBe(true);
});

test("closing frees exposure and the slot", () => {
  const g = createRiskGuard(cfg);
  g.recordOpen({ usd: 40, conditionId: "m1", now: 0 });
  expect(g.state.exposureUsd).toBe(40);
  g.recordClose({ costUsd: 40, proceedsUsd: 45, conditionId: "m1" });
  expect(g.state.exposureUsd).toBe(0);
  expect(g.state.openPositions).toBe(0);
});
