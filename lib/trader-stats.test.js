import { afterEach, describe, expect, test } from "bun:test";
import { computeStats, parseQuery, timeWindows, traderReport } from "./trader-stats.js";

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

describe("timeWindows", () => {
  test("covers the whole range with no gaps or overlap, newest first", () => {
    const w = timeWindows(1000, 2000, 4);
    expect(w).toHaveLength(4);
    expect(w[0].end).toBeNull();          // newest is open-ended
    expect(w.at(-1).start).toBeNull();    // oldest is open-ended
    for (let i = 0; i < w.length - 1; i++) expect(w[i].start).toBe(w[i + 1].end + 1);
  });
});

describe("traderReport", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const wallet = "0x" + "a".repeat(40);
  const row = (id, over) => ({ condition_id: "0x" + id, outcome: "Yes", status: "CLOSED", realized_pnl: 5, avg_price: 0.5, total_size: 10, last_event_at: 1500, first_entry_at: 1400, ...over });
  const reply = body => new Response(JSON.stringify(body));

  function mock({ closedHasMore }) {
    const calls = [];
    globalThis.fetch = async url => {
      const u = new URL(url);
      calls.push(u);
      const q = u.searchParams;
      if (u.pathname === "/public-profile") return reply({ name: "whale" });
      if (u.pathname === "/v2/value") return reply({ data: { value: 123 } });
      if (u.pathname === "/v2/user-stats") return reply({ data: { trades: 3000, join_date: 1000 } });
      if (u.pathname === "/v2/activity") return reply({ data: [{ timestamp: 1400 }] });
      if (u.pathname === "/v2/positions" && q.get("status") === "CLOSED") {
        if (q.has("start") || q.has("end")) return reply({ data: [row("w" + (q.get("start") || "oldest")), row("first")], pagination: { has_more: false } });
        return reply({ data: [row("first")], pagination: { has_more: closedHasMore, next_cursor: closedHasMore ? "c1" : null } });
      }
      if (u.pathname === "/v2/positions") return reply({ data: [row("open", { status: "OPEN", realized_pnl: 0, current_price: 0.4 })], pagination: { has_more: false } });
      return new Response("{}", { status: 404 });
    };
    return calls;
  }

  test("uses only v2 data routes and one closed page for a small account", async () => {
    const calls = mock({ closedHasMore: false });
    const r = await traderReport(wallet);
    const data = calls.filter(u => u.host === "data-api.polymarket.com");
    expect(data.every(u => u.pathname.startsWith("/v2/"))).toBe(true);
    expect(data.filter(u => u.searchParams.get("status") === "CLOSED")).toHaveLength(1);
    expect(r).toMatchObject({ partial: false, portfolioValue: 123, marketsTraded: 3000, wins: 1, counts: { closed: 1, open: 1 } });
  });

  test("a large account is read in parallel time windows and deduped", async () => {
    const calls = mock({ closedHasMore: true });
    const r = await traderReport(wallet);
    const windows = calls.filter(u => u.searchParams.get("status") === "CLOSED" && (u.searchParams.has("start") || u.searchParams.has("end")));
    expect(windows).toHaveLength(5);                                  // ceil(3000 / 600)
    expect(windows.some(u => u.searchParams.has("cursor"))).toBe(false);
    expect(r.counts.closed).toBe(6);                                   // "first" once, plus one per window
    expect(r.partial).toBe(false);
  });

  test("an exhausted time budget returns a flagged partial report, not an error", async () => {
    mock({ closedHasMore: true });
    const r = await traderReport(wallet, { budgetMs: -1 });
    expect(r.partial).toBe(true);
    expect(r.warnings[0]).toContain("too large");
    expect(r.counts.closed).toBe(1);
  });

  test("a retired route fails at once with a clear message", async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ error: "retired" }), { status: 410 }); };
    await expect(traderReport(wallet)).rejects.toThrow("retired");
    expect(calls).toBeLessThanOrEqual(7);                              // one per parallel request, no retries
  });
});
