// Position sizing for copy trades.
//
// Kelly for a binary outcome bought at price c (cost per share, pays 1 on win):
//   net odds b = (1 - c) / c
//   f* = (p·b - (1 - p)) / b  =  (p - c) / (1 - c)
// f* is 0 when p == c (no edge) and negative when p < c (do not bet).
//
// The hard part is p. Win rate is the wrong input: a wallet that buys 90c
// favourites wins ~85% of the time with no edge at all, and feeding that in as p
// would systematically over-bet favourites. Realised return on stake is the
// right input, because it is already edge-relative-to-price:
//   a wallet returning roi on stake at market price c implies p = c · (1 + roi)
// which recovers exactly roi in expectation, so the two definitions agree.

export const DEFAULTS = {
  kellyFraction: 0.25,   // full Kelly badly over-bets when p is even slightly wrong
  shrinkageK: 20,        // empirical-Bayes shrink of roi toward 0 by sample size
  maxBankrollFraction: 0.02,
  maxTradeUsd: 25,
  whaleFraction: 0.002,  // never take a meaningful share of the whale's own size
  minOrderUsd: 5,
  maxPrice: 0.97,        // no edge worth having this close to resolution
  minPrice: 0.03,
};

// A wallet with 5 settled markets has not proven a 40% edge. Shrink toward zero
// by sample size so thin records cannot drive large bets.
export function shrinkRoi(roi, decided, k = DEFAULTS.shrinkageK) {
  if (!Number.isFinite(roi) || !Number.isFinite(decided) || decided <= 0) return 0;
  return roi * (decided / (decided + k));
}

export function impliedProbability(price, roi) {
  if (!Number.isFinite(price) || price <= 0 || price >= 1) return null;
  if (!Number.isFinite(roi)) return null;
  const p = price * (1 + roi);
  if (!Number.isFinite(p)) return null;
  return Math.min(0.99, Math.max(0, p));
}

export function kellyFraction(price, probability) {
  if (!Number.isFinite(price) || price <= 0 || price >= 1) return 0;
  if (!Number.isFinite(probability)) return 0;
  const f = (probability - price) / (1 - price);
  return Number.isFinite(f) && f > 0 ? Math.min(1, f) : 0;
}

/**
 * Size one copy trade. Returns {usd, reason, ...diagnostics}; usd is 0 when the
 * trade should be skipped, with reason saying which gate rejected it.
 *
 * Every cap is applied as a minimum, so the most conservative one always wins.
 */
export function sizeTrade({ price, whaleRoi, whaleDecided, whaleNotionalUsd, bankrollUsd, config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  const out = { usd: 0, price, kelly: 0, probability: null, roi: 0, reason: "" };

  if (!Number.isFinite(price) || price <= 0 || price >= 1) return { ...out, reason: "price out of range" };
  if (price > cfg.maxPrice) return { ...out, reason: `price ${price} above ${cfg.maxPrice} cap` };
  if (price < cfg.minPrice) return { ...out, reason: `price ${price} below ${cfg.minPrice} floor` };
  if (!Number.isFinite(bankrollUsd) || bankrollUsd <= 0) return { ...out, reason: "no bankroll" };

  const roi = shrinkRoi(whaleRoi, whaleDecided, cfg.shrinkageK);
  out.roi = roi;
  if (roi <= 0) return { ...out, reason: "no demonstrated edge after shrinkage" };

  const probability = impliedProbability(price, roi);
  out.probability = probability;
  const kelly = kellyFraction(price, probability);
  out.kelly = kelly;
  if (kelly <= 0) return { ...out, reason: "kelly fraction not positive" };

  const caps = [
    { usd: kelly * cfg.kellyFraction * bankrollUsd, name: "kelly" },
    { usd: cfg.maxBankrollFraction * bankrollUsd, name: "bankroll cap" },
    { usd: cfg.maxTradeUsd, name: "per-trade cap" },
  ];
  if (Number.isFinite(whaleNotionalUsd) && whaleNotionalUsd > 0) {
    caps.push({ usd: cfg.whaleFraction * whaleNotionalUsd, name: "whale-size cap" });
  }
  const binding = caps.reduce((a, b) => (b.usd < a.usd ? b : a));
  const usd = Math.floor(binding.usd * 100) / 100;

  if (usd < cfg.minOrderUsd) {
    return { ...out, reason: `sized ${usd} below ${cfg.minOrderUsd} minimum (${binding.name})`, binding: binding.name };
  }
  return { ...out, usd, binding: binding.name, reason: "ok" };
}
