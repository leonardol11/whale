import { sizeTrade } from "./sizing.js";

// Copy-trade engine.
//
// Entry fires on ATTRIBUTED trades only. The market websocket carries no wallet
// address, so a trade is anonymous for the 5-10s until Polygon settlement names
// the taker. Copying before that would mean copying every whale indiscriminately,
// including the losing ones, so the engine deliberately pays the latency.
//
// The exchange client is injected. Every decision below is therefore testable
// against a fake, and the real SDK is wired in exactly one place.

export const TRADER_DEFAULTS = {
  minDecided: 20,          // settled markets required before a wallet is copyable
  minRoi: 0.05,            // shrunk return on stake required
  minWinRate: 0.5,
  stopLossPct: 0.25,       // exit if price falls this far below entry
  takeProfitPct: null,     // null disables
  mirrorWhaleExit: true,
  slippagePct: 0.02,       // maxPrice = fill estimate * (1 + this)
  exitPollMs: 15_000,
  maxHoldMs: 7 * 24 * 3_600_000,
};

const now = () => Date.now();

export function createCopyTrader({
  client,                  // {estimateMarketPrice, placeMarketOrder}
  scorer,                  // {get(wallet) -> score}
  risk,                    // createRiskGuard()
  getBankrollUsd,
  getPrice,                // (asset) -> current price 0..1, or null
  config = {},
  sizing = {},
  onEvent = () => {},
  live = false,            // false = decide and log, place nothing
} = {}) {
  const cfg = { ...TRADER_DEFAULTS, ...config };
  const positions = new Map();     // asset -> position
  const inFlight = new Set();
  let exitTimer = null;
  let running = false;

  const emit = (type, data) => { try { onEvent({ type, at: now(), ...data }); } catch { /* listeners must not break trading */ } };
  const skip = (trade, reason, extra = {}) => {
    emit("skip", { reason, wallet: trade.proxyWallet, asset: trade.asset, title: trade.title, ...extra });
    return { placed: false, reason };
  };

  async function onTrade(trade) {
    if (!running) return { placed: false, reason: "not running" };
    // Entry requires a named wallet, which only settlement provides.
    if (!trade || trade.attribution !== "identified" || !trade.proxyWallet) return { placed: false, reason: "unattributed" };
    if (trade.settlement === "reverted") return { placed: false, reason: "reverted" };

    if (cfg.mirrorWhaleExit && trade.side === "SELL") {
      const held = positions.get(trade.asset);
      if (held && held.wallet === trade.proxyWallet.toLowerCase()) {
        await closePosition(trade.asset, "whale exited");
        return { placed: false, reason: "mirrored whale exit" };
      }
    }
    if (trade.side !== "BUY") return skip(trade, "not a buy");
    if (!trade.asset || !trade.conditionId) return skip(trade, "missing market identifiers");
    if (positions.has(trade.asset)) return skip(trade, "already holding this asset");
    if (inFlight.has(trade.asset)) return skip(trade, "order already in flight");

    let score;
    try { score = await scorer.get(trade.proxyWallet); }
    catch (error) { return skip(trade, `wallet score unavailable: ${error.message}`); }

    if (!score || !score.decided) return skip(trade, "no settled history");
    if (score.decided < cfg.minDecided) return skip(trade, `only ${score.decided} settled markets (need ${cfg.minDecided})`);
    if (!Number.isFinite(score.roi) || score.roi < cfg.minRoi) {
      return skip(trade, `roi ${(100 * (score.roi ?? 0)).toFixed(1)}% below ${(100 * cfg.minRoi).toFixed(0)}%`, { winRate: score.winRate });
    }
    if (Number.isFinite(cfg.minWinRate) && (score.winRate ?? 0) < cfg.minWinRate) {
      return skip(trade, `win rate ${(100 * (score.winRate ?? 0)).toFixed(0)}% below ${(100 * cfg.minWinRate).toFixed(0)}%`);
    }

    // Size against the CURRENT book, not the whale's historical fill price. By
    // now the price has moved, often because their order consumed the liquidity.
    const price = getPrice(trade.asset) ?? trade.price;
    const bankroll = await getBankrollUsd();
    const sized = sizeTrade({
      price,
      whaleRoi: score.roi,
      whaleDecided: score.decided,
      whaleNotionalUsd: Number.isFinite(trade.size) && Number.isFinite(trade.price) ? trade.size * trade.price : null,
      bankrollUsd: bankroll,
      config: sizing,
    });
    if (!sized.usd) return skip(trade, sized.reason, { price, bankroll });

    const gate = risk.check({ usd: sized.usd, conditionId: trade.conditionId });
    if (!gate.ok) return skip(trade, `risk: ${gate.reason}`, { usd: sized.usd });

    inFlight.add(trade.asset);
    try {
      const estimate = await client.estimateMarketPrice({
        tokenId: trade.asset, side: "BUY", amount: String(sized.usd), orderType: "FAK",
      });
      const estimated = Number(estimate);
      if (!Number.isFinite(estimated) || estimated <= 0 || estimated >= 1) {
        return skip(trade, `unusable price estimate ${estimate}`);
      }
      // Cap the fill. FAK partially fills rather than chasing the book up.
      const maxPrice = Math.min(0.99, estimated * (1 + cfg.slippagePct));

      if (!live) {
        emit("paper-entry", { wallet: trade.proxyWallet, asset: trade.asset, title: trade.title, usd: sized.usd, estimated, maxPrice, kelly: sized.kelly, roi: sized.roi, binding: sized.binding });
        return { placed: false, reason: "paper mode", sized };
      }

      const order = await client.placeMarketOrder({
        tokenId: trade.asset, side: "BUY", amount: String(sized.usd),
        maxPrice: String(maxPrice), orderType: "FAK",
      });
      const filledUsd = Number(order?.filledAmount ?? order?.makingAmount ?? sized.usd);
      const fillPrice = Number(order?.price ?? estimated);
      if (!order || order.status === "rejected" || !Number.isFinite(filledUsd) || filledUsd <= 0) {
        return skip(trade, `order not filled (${order?.status ?? "no response"})`);
      }

      const position = {
        asset: trade.asset, conditionId: trade.conditionId, title: trade.title, outcome: trade.outcome,
        wallet: trade.proxyWallet.toLowerCase(), costUsd: filledUsd, entryPrice: fillPrice,
        shares: fillPrice > 0 ? filledUsd / fillPrice : 0, openedAt: now(), high: fillPrice,
        orderId: order.orderId ?? order.id ?? null,
      };
      positions.set(trade.asset, position);
      risk.recordOpen({ usd: filledUsd, conditionId: trade.conditionId });
      emit("entry", { ...position, kelly: sized.kelly, roi: sized.roi, binding: sized.binding });
      return { placed: true, position };
    } catch (error) {
      return skip(trade, `order failed: ${error.message}`);
    } finally {
      inFlight.delete(trade.asset);
    }
  }

  async function closePosition(asset, reason) {
    const position = positions.get(asset);
    if (!position || inFlight.has(asset)) return null;
    inFlight.add(asset);
    try {
      const price = getPrice(asset);
      if (!live) {
        positions.delete(asset);
        const proceeds = Number.isFinite(price) ? price * position.shares : 0;
        risk.recordClose({ costUsd: position.costUsd, proceedsUsd: proceeds, conditionId: position.conditionId });
        emit("paper-exit", { ...position, reason, price, proceeds, pnl: proceeds - position.costUsd });
        return { closed: true };
      }
      // A stop is best effort: binary markets gap and thin books may not fill.
      const minPrice = Number.isFinite(price) ? String(Math.max(0.01, price * (1 - cfg.slippagePct))) : "0.01";
      const order = await client.placeMarketOrder({
        tokenId: asset, side: "SELL", shares: String(position.shares),
        minPrice, orderType: "FAK",
      });
      const proceeds = Number(order?.filledAmount ?? 0);
      if (!order || order.status === "rejected") {
        emit("exit-failed", { ...position, reason, detail: order?.status ?? "no response" });
        return { closed: false };
      }
      positions.delete(asset);
      risk.recordClose({ costUsd: position.costUsd, proceedsUsd: proceeds, conditionId: position.conditionId });
      emit("exit", { ...position, reason, proceeds, pnl: proceeds - position.costUsd });
      return { closed: true, proceeds };
    } catch (error) {
      emit("exit-failed", { asset, reason, detail: error.message });
      return { closed: false };
    } finally {
      inFlight.delete(asset);
    }
  }

  async function sweepExits() {
    for (const [asset, position] of [...positions]) {
      const price = getPrice(asset);
      if (Number.isFinite(price)) {
        if (price > position.high) position.high = price;
        if (price <= position.entryPrice * (1 - cfg.stopLossPct)) {
          await closePosition(asset, `stop loss at ${price}`);
          continue;
        }
        if (Number.isFinite(cfg.takeProfitPct) && price >= position.entryPrice * (1 + cfg.takeProfitPct)) {
          await closePosition(asset, `take profit at ${price}`);
          continue;
        }
      }
      if (now() - position.openedAt > cfg.maxHoldMs) await closePosition(asset, "max hold reached");
    }
  }

  return {
    onTrade,
    closePosition,
    sweepExits,
    start() {
      if (running) return;
      running = true;
      const tick = async () => {
        if (!running) return;
        try { await sweepExits(); } catch (error) { emit("sweep-failed", { detail: error.message }); }
        if (running) exitTimer = setTimeout(tick, cfg.exitPollMs);
      };
      exitTimer = setTimeout(tick, cfg.exitPollMs);
      emit("started", { live, config: cfg });
    },
    stop() {
      running = false;
      clearTimeout(exitTimer);
      exitTimer = null;
      emit("stopped", {});
    },
    get positions() { return [...positions.values()]; },
    get state() { return { running, live, positions: positions.size, risk: risk.state }; },
  };
}
