import { test, expect } from "bun:test";
import { createCopyTrader } from "./trader.js";
import { createRiskGuard } from "./risk.js";

// A fake exchange that records every call, so a test can assert that no order
// was ever sent — the property that actually matters for money safety.
function fakeClient({ estimate = 0.6, fill = null, reject = false } = {}) {
  const calls = [];
  return {
    calls,
    async estimateMarketPrice(args) { calls.push(["estimate", args]); return String(estimate); },
    async placeMarketOrder(args) {
      calls.push(["order", args]);
      if (reject) return { status: "rejected" };
      return { status: "matched", orderId: "o" + calls.length, price: estimate, filledAmount: fill ?? Number(args.amount ?? 0) };
    },
  };
}

const goodScore = { decided: 100, roi: 0.4, winRate: 0.62, net: 4000, staked: 10000, wins: 62 };
function harness(over = {}) {
  const client = over.client ?? fakeClient();
  const events = [];
  const trader = createCopyTrader({
    client,
    scorer: { get: async () => over.score ?? goodScore },
    risk: over.risk ?? createRiskGuard({ maxPerMarketUsd: 1000, maxTotalExposureUsd: 1000, cooldownMs: 0 }),
    getBankrollUsd: async () => over.bankroll ?? 5000,
    getPrice: over.getPrice ?? (() => 0.6),
    config: over.config,
    sizing: over.sizing,
    onEvent: e => events.push(e),
    live: over.live ?? true,
  });
  trader.start();
  return { trader, client, events };
}

const buy = (o = {}) => ({
  id: "t1", asset: "a1", conditionId: "c1", title: "Market", outcome: "Yes",
  side: "BUY", price: 0.6, size: 50000, attribution: "identified",
  proxyWallet: "0xabc", settlement: "confirmed", ...o,
});

test("copies a qualifying whale buy", async () => {
  const { trader, client } = harness();
  const r = await trader.onTrade(buy());
  expect(r.placed).toBe(true);
  expect(client.calls.some(c => c[0] === "order")).toBe(true);
  expect(trader.positions).toHaveLength(1);
});

test("never orders on an unattributed trade", async () => {
  const { trader, client } = harness();
  await trader.onTrade(buy({ attribution: "pending", proxyWallet: null }));
  expect(client.calls).toHaveLength(0);
});

test("never orders on a reverted trade", async () => {
  const { trader, client } = harness();
  await trader.onTrade(buy({ settlement: "reverted" }));
  expect(client.calls).toHaveLength(0);
});

test("high win rate with poor roi is refused", async () => {
  // The favourite-buyer case: wins often, earns nothing.
  const { trader, client } = harness({ score: { decided: 200, roi: 0.001, winRate: 0.85 } });
  const r = await trader.onTrade(buy());
  expect(r.placed).toBe(false);
  expect(r.reason).toContain("roi");
  expect(client.calls).toHaveLength(0);
});

test("thin history is refused", async () => {
  const { trader, client } = harness({ score: { decided: 4, roi: 0.9, winRate: 0.9 } });
  expect((await trader.onTrade(buy())).reason).toContain("settled markets");
  expect(client.calls).toHaveLength(0);
});

test("a scoring failure refuses rather than trading blind", async () => {
  const events = [];
  const trader = createCopyTrader({
    client: fakeClient(),
    scorer: { get: async () => { throw new Error("api down"); } },
    risk: createRiskGuard(),
    getBankrollUsd: async () => 5000,
    getPrice: () => 0.6,
    onEvent: e => events.push(e),
    live: true,
  });
  trader.start();
  const r = await trader.onTrade(buy());
  expect(r.placed).toBe(false);
  expect(r.reason).toContain("wallet score unavailable");
});

test("does not double up on an asset already held", async () => {
  const { trader, client } = harness();
  await trader.onTrade(buy());
  const before = client.calls.length;
  const r = await trader.onTrade(buy({ id: "t2" }));
  expect(r.reason).toContain("already holding");
  expect(client.calls).toHaveLength(before);
});

test("risk halt blocks entry", async () => {
  const risk = createRiskGuard();
  risk.halt("kill switch");
  const { trader, client } = harness({ risk });
  expect((await trader.onTrade(buy())).reason).toContain("risk");
  expect(client.calls).toHaveLength(0);
});

test("paper mode decides but never sends an order", async () => {
  const { trader, client, events } = harness({ live: false });
  const r = await trader.onTrade(buy());
  expect(r.placed).toBe(false);
  expect(r.reason).toBe("paper mode");
  expect(client.calls.some(c => c[0] === "order")).toBe(false);
  expect(events.some(e => e.type === "paper-entry")).toBe(true);
});

test("buy is capped by slippage above the estimate", async () => {
  const { trader, client } = harness({ config: { slippagePct: 0.02 } });
  await trader.onTrade(buy());
  const order = client.calls.find(c => c[0] === "order")[1];
  expect(Number(order.maxPrice)).toBeCloseTo(0.6 * 1.02, 6);
});

test("stop loss exits when price falls through it", async () => {
  let price = 0.6;
  const { trader, events } = harness({ getPrice: () => price, config: { stopLossPct: 0.25 } });
  await trader.onTrade(buy());
  price = 0.44;                       // 26% below entry
  await trader.sweepExits();
  expect(trader.positions).toHaveLength(0);
  expect(events.find(e => e.type === "exit").reason).toContain("stop loss");
});

test("stop loss does not fire above the threshold", async () => {
  let price = 0.6;
  const { trader } = harness({ getPrice: () => price, config: { stopLossPct: 0.25 } });
  await trader.onTrade(buy());
  price = 0.47;                       // 21.7% below entry, inside the stop
  await trader.sweepExits();
  expect(trader.positions).toHaveLength(1);
});

test("mirrors the whale's exit", async () => {
  const { trader, events } = harness();
  await trader.onTrade(buy());
  expect(trader.positions).toHaveLength(1);
  await trader.onTrade(buy({ id: "t3", side: "SELL" }));
  expect(trader.positions).toHaveLength(0);
  expect(events.find(e => e.type === "exit").reason).toBe("whale exited");
});

test("a different wallet selling does not close our position", async () => {
  const { trader } = harness();
  await trader.onTrade(buy());
  await trader.onTrade(buy({ id: "t4", side: "SELL", proxyWallet: "0xother" }));
  expect(trader.positions).toHaveLength(1);
});

test("a rejected order leaves no phantom position", async () => {
  const { trader } = harness({ client: fakeClient({ reject: true }) });
  const r = await trader.onTrade(buy());
  expect(r.placed).toBe(false);
  expect(trader.positions).toHaveLength(0);
  expect(trader.state.risk.openPositions).toBe(0);
});

test("stopped trader places nothing", async () => {
  const { trader, client } = harness();
  trader.stop();
  await trader.onTrade(buy());
  expect(client.calls).toHaveLength(0);
});

test("exposure released on exit lets a new position open", async () => {
  const risk = createRiskGuard({ maxOpenPositions: 1, cooldownMs: 0, maxTotalExposureUsd: 1000, maxPerMarketUsd: 1000 });
  const { trader } = harness({ risk });
  await trader.onTrade(buy());
  expect((await trader.onTrade(buy({ id: "t5", asset: "a2", conditionId: "c2" }))).placed).toBe(false);
  await trader.closePosition("a1", "manual");
  expect((await trader.onTrade(buy({ id: "t6", asset: "a2", conditionId: "c2" }))).placed).toBe(true);
});
