import { describe, expect, test } from "bun:test";
import { computeStats, parseQuery } from "./trader-stats.js";

const pos = over => ({
  conditionId: "0x" + Math.random().toString(16).slice(2), outcome: "Yes", title: "m", status: "CLOSED",
  redeemable: false, avgPrice: 0.5, curPrice: 1, cost: 10, value: 0,
  realizedPnl: 0, unrealizedPnl: 0, totalPnl: 0, firstEntry: 0, lastEvent: 0, ...over,
});

describe("parseQuery", () => {
  test("wallet, profile URLs and usernames", () => {
    const w = "0x56687bf447db6ffa42ffe2204a05edaa20f55839";
    expect(parseQuery(w.toUpperCase().replace("0X", "0x"))).toEqual({ wallet: w });
    expect(parseQuery(`https://polymarket.com/profile/${w}`)).toEqual({ wallet: w });
    expect(parseQuery("polymarket.com/@Theo4")).toEqual({ username: "Theo4" });
    expect(parseQuery("@Theo4")).toEqual({ username: "Theo4" });
    expect(() => parseQuery("0x123")).toThrow();
    expect(() => parseQuery("  ")).toThrow();
  });
});

describe("computeStats", () => {
  test("unredeemed losers lower the true win rate below the naive one", () => {
    const s = computeStats({
      closed: [pos({ realizedPnl: 5 }), pos({ realizedPnl: 3 })],
      current: [pos({ status: "REDEEMABLE", redeemable: true, curPrice: 0, totalPnl: -10, realizedPnl: -0.1 })],
    });
    expect(s.naiveWinRate).toBe(1);
    expect(s.trueWinRate).toBeCloseTo(2 / 3);
    expect(s.hiddenLosses).toBe(1);
    expect(s.biggestLoss.pnl).toBe(-10); // total_pnl, not the fee-only realized_pnl
    expect(s.profitFactor).toBeCloseTo(0.8);
  });

  test("dedupes by condition and outcome, skips zero-cost shares and mid-price resolutions", () => {
    const dup = pos({ conditionId: "0xa", realizedPnl: 4 });
    const s = computeStats({
      closed: [dup, { ...dup }],
      current: [
        pos({ status: "REDEEMABLE", redeemable: true, curPrice: 0, cost: 0, totalPnl: 0 }),
        pos({ status: "REDEEMABLE", redeemable: true, curPrice: 0.5, totalPnl: 0 }),
        pos({ status: "OPEN", curPrice: 0.4, unrealizedPnl: -2, value: 8 }),
      ],
    });
    expect(s.wins).toBe(1);
    expect(s.losses).toBe(0);
    expect(s.counts).toEqual({ closed: 1, redeemable: 2, open: 1, pending: 1 });
    expect(s.unrealizedPnl).toBe(-2);
    expect(s.warnings.some(w => w.includes("Only 1 resolved"))).toBe(true);
  });

  test("warns when wins come from near-certain entries", () => {
    const s = computeStats({ closed: [pos({ realizedPnl: 0.5, avgPrice: 0.95 })], current: [] });
    expect(s.warnings.some(w => w.includes("near-certain"))).toBe(true);
  });
});
