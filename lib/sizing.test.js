import { test, expect } from "bun:test";
import { sizeTrade, kellyFraction, impliedProbability, shrinkRoi, DEFAULTS } from "./sizing.js";

test("no edge means no bet", () => {
  expect(kellyFraction(0.5, 0.5)).toBe(0);
  expect(kellyFraction(0.5, 0.4)).toBe(0);
});

test("kelly grows with edge and is capped at 1", () => {
  expect(kellyFraction(0.5, 0.6)).toBeCloseTo(0.2, 6);
  expect(kellyFraction(0.5, 0.75)).toBeCloseTo(0.5, 6);
  expect(kellyFraction(0.5, 1)).toBe(1);
});

test("implied probability recovers the roi it was built from", () => {
  const price = 0.6, roi = 0.1;
  const p = impliedProbability(price, roi);
  expect(p / price - 1).toBeCloseTo(roi, 9);   // EV per dollar staked == roi
});

test("shrinkage pulls thin records toward zero", () => {
  expect(shrinkRoi(0.5, 5)).toBeCloseTo(0.5 * 5 / 25, 9);
  expect(shrinkRoi(0.5, 200)).toBeGreaterThan(0.45);
  expect(shrinkRoi(0.5, 0)).toBe(0);
  expect(shrinkRoi(NaN, 10)).toBe(0);
});

const base = { price: 0.5, whaleRoi: 0.4, whaleDecided: 200, whaleNotionalUsd: 100000, bankrollUsd: 1000 };

test("a favourite-buyer with no edge is not sized up", () => {
  // 85% win rate but zero return on stake: must not bet.
  const r = sizeTrade({ ...base, price: 0.85, whaleRoi: 0 });
  expect(r.usd).toBe(0);
  expect(r.reason).toContain("edge");
});

test("negative-roi whale is rejected", () => {
  expect(sizeTrade({ ...base, whaleRoi: -0.3 }).usd).toBe(0);
});

test("extreme prices are refused", () => {
  expect(sizeTrade({ ...base, price: 0.99 }).usd).toBe(0);
  expect(sizeTrade({ ...base, price: 0.01 }).usd).toBe(0);
  expect(sizeTrade({ ...base, price: 1 }).reason).toBe("price out of range");
  expect(sizeTrade({ ...base, price: 0 }).reason).toBe("price out of range");
});

test("size never exceeds any single cap", () => {
  const r = sizeTrade(base);
  expect(r.usd).toBeLessThanOrEqual(DEFAULTS.maxTradeUsd);
  expect(r.usd).toBeLessThanOrEqual(DEFAULTS.maxBankrollFraction * base.bankrollUsd);
  expect(r.usd).toBeLessThanOrEqual(DEFAULTS.whaleFraction * base.whaleNotionalUsd);
});

test("the binding cap is reported", () => {
  // Huge bankroll: the per-trade dollar cap should bind.
  const r = sizeTrade({ ...base, bankrollUsd: 10_000_000, whaleNotionalUsd: 100_000_000 });
  expect(r.binding).toBe("per-trade cap");
  expect(r.usd).toBe(DEFAULTS.maxTradeUsd);
});

test("whale-size cap binds on a small whale trade", () => {
  const r = sizeTrade({ ...base, bankrollUsd: 1_000_000, whaleNotionalUsd: 12000 });
  expect(r.binding).toBe("whale-size cap");
  expect(r.usd).toBeLessThanOrEqual(24);
});

test("dust orders are refused rather than sent", () => {
  const r = sizeTrade({ ...base, bankrollUsd: 50 });
  expect(r.usd).toBe(0);
  expect(r.reason).toContain("minimum");
});

test("no bankroll means no order", () => {
  expect(sizeTrade({ ...base, bankrollUsd: 0 }).usd).toBe(0);
  expect(sizeTrade({ ...base, bankrollUsd: NaN }).usd).toBe(0);
});

test("thin sample cannot drive a large bet", () => {
  // Lift the flat caps so Kelly itself is what binds, isolating shrinkage.
  const config = { maxTradeUsd: 1e9, maxBankrollFraction: 1, whaleFraction: 1 };
  const thin = sizeTrade({ ...base, whaleDecided: 5, bankrollUsd: 100000, config });
  const thick = sizeTrade({ ...base, whaleDecided: 500, bankrollUsd: 100000, config });
  expect(thin.usd).toBeLessThan(thick.usd);
  expect(thin.usd).toBeGreaterThan(0);
});
