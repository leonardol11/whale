// Hard limits enforced before any order is sent. These are the last line
// between a logic bug and the account, so every gate fails closed: anything not
// positively verified is a rejection, never a default-allow.

export const RISK_DEFAULTS = {
  maxOpenPositions: 10,
  maxTotalExposureUsd: 250,
  maxDailyLossUsd: 100,
  maxOrdersPerHour: 30,
  maxPerMarketUsd: 50,
  cooldownMs: 60_000,      // per market, stops one whale's fills becoming N copies
};

export function createRiskGuard(config = {}) {
  const cfg = { ...RISK_DEFAULTS, ...config };
  const orders = [];               // timestamps, for the hourly rate limit
  const lastMarketOrderAt = new Map();
  const perMarketUsd = new Map();
  let openPositions = 0;
  let exposureUsd = 0;
  let realisedTodayUsd = 0;
  let dayStamp = new Date().toISOString().slice(0, 10);
  let halted = null;

  function rollDay() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== dayStamp) {
      dayStamp = today;
      realisedTodayUsd = 0;
      // A new day clears a loss-limit halt, but never a manual or error halt.
      if (halted === "daily loss limit reached") halted = null;
    }
  }

  return {
    /** @returns {{ok: true} | {ok: false, reason: string}} */
    check({ usd, conditionId, now = Date.now() }) {
      rollDay();
      if (halted) return { ok: false, reason: `halted: ${halted}` };
      if (!Number.isFinite(usd) || usd <= 0) return { ok: false, reason: "invalid size" };
      if (!conditionId) return { ok: false, reason: "missing market id" };
      if (openPositions >= cfg.maxOpenPositions) return { ok: false, reason: `at ${cfg.maxOpenPositions} open positions` };
      if (exposureUsd + usd > cfg.maxTotalExposureUsd) {
        return { ok: false, reason: `exposure ${(exposureUsd + usd).toFixed(2)} over ${cfg.maxTotalExposureUsd} cap` };
      }
      if (-realisedTodayUsd >= cfg.maxDailyLossUsd) {
        halted = "daily loss limit reached";
        return { ok: false, reason: `halted: ${halted}` };
      }
      const inMarket = perMarketUsd.get(conditionId) || 0;
      if (inMarket + usd > cfg.maxPerMarketUsd) {
        return { ok: false, reason: `market exposure ${(inMarket + usd).toFixed(2)} over ${cfg.maxPerMarketUsd} cap` };
      }
      const last = lastMarketOrderAt.get(conditionId);
      if (last !== undefined && now - last < cfg.cooldownMs) {
        return { ok: false, reason: `market in cooldown for ${Math.ceil((cfg.cooldownMs - (now - last)) / 1000)}s` };
      }
      while (orders.length && now - orders[0] > 3_600_000) orders.shift();
      if (orders.length >= cfg.maxOrdersPerHour) return { ok: false, reason: `at ${cfg.maxOrdersPerHour} orders/hour` };
      return { ok: true };
    },

    // Called only after an order actually fills, never on submission.
    recordOpen({ usd, conditionId, now = Date.now() }) {
      orders.push(now);
      lastMarketOrderAt.set(conditionId, now);
      perMarketUsd.set(conditionId, (perMarketUsd.get(conditionId) || 0) + usd);
      openPositions++;
      exposureUsd += usd;
    },

    recordClose({ costUsd, proceedsUsd, conditionId }) {
      rollDay();
      openPositions = Math.max(0, openPositions - 1);
      exposureUsd = Math.max(0, exposureUsd - costUsd);
      realisedTodayUsd += proceedsUsd - costUsd;
      const remaining = (perMarketUsd.get(conditionId) || 0) - costUsd;
      if (remaining > 0.01) perMarketUsd.set(conditionId, remaining);
      else perMarketUsd.delete(conditionId);
      if (-realisedTodayUsd >= cfg.maxDailyLossUsd) halted = "daily loss limit reached";
    },

    halt(reason) { halted = reason || "halted manually"; },
    resume() { halted = null; },
    get state() {
      rollDay();
      return {
        halted, openPositions, exposureUsd, realisedTodayUsd, dayStamp,
        ordersLastHour: orders.filter(t => Date.now() - t <= 3_600_000).length,
        limits: cfg,
      };
    },
  };
}
