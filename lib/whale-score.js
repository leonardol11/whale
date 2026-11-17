const DATA_API = "https://data-api.polymarket.com";

// Score a wallet from ONE ledger over ONE window: its recent public activity.
// Buys are cost, sells and redemptions are proceeds, and a market counts only
// once the wallet holds no open position in it.
//
// The two obvious sources are each wrong alone. /positions retains only losing
// settled rows (winners are redeemed and vanish), so it scores ~0% for everyone.
// Redemptions are all-time while /positions is a current snapshot, so that ratio
// scores ~90% for everyone, including wallets deep in the red. Pairing cost and
// proceeds inside a single window is what makes the figures track realised P&L.
export function scoreLedger(activity, positions) {
  // Any position still carrying value is unrealised, so the market is not
  // decided yet. That includes curPrice === 1: an unredeemed winner. Counting
  // those as settled would book them as total losses, since no REDEEM proceeds
  // have landed in the ledger. Only curPrice === 0 is settled-and-worthless.
  const open = new Set(
    positions.filter(p => Number.isFinite(p.curPrice) && p.curPrice > 0).map(p => p.conditionId),
  );
  const book = new Map();
  for (const a of activity) {
    if (!a || !a.conditionId || !Number.isFinite(a.usdcSize) || a.usdcSize <= 0) continue;
    let b = book.get(a.conditionId);
    if (!b) book.set(a.conditionId, b = { spent: 0, got: 0 });
    if (a.type === "TRADE" && a.side === "BUY") b.spent += a.usdcSize;
    else if (a.type === "TRADE" && a.side === "SELL") b.got += a.usdcSize;
    else if (a.type === "REDEEM") b.got += a.usdcSize;
  }
  let wins = 0, decided = 0, net = 0, staked = 0;
  for (const [conditionId, b] of book) {
    if (open.has(conditionId) || b.spent <= 0) continue;
    decided++;
    staked += b.spent;
    net += b.got - b.spent;
    if (b.got > b.spent) wins++;
  }
  return {
    wins, decided, net, staked,
    winRate: decided ? wins / decided : null,
    // Return on stake is the input Kelly needs: it is edge relative to the
    // prices actually paid, so it does not reward buying favourites.
    roi: staked > 0 ? net / staked : null,
  };
}

async function getJson(url, signal) {
  const res = await fetch(url, { signal, headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${url.pathname} HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body?.data)) throw new Error(`${url.pathname} returned an unexpected shape`);
  return body.data;
}

export async function scoreWallet(wallet, { limit = 500, signal } = {}) {
  // Only trades and redemptions enter the ledger, so the window is not spent on
  // rebates, rewards and conversions.
  const activity = new URL("/v2/activity", DATA_API);
  activity.searchParams.set("user", wallet);
  activity.searchParams.set("type", "TRADE,REDEEM");
  activity.searchParams.set("limit", String(limit));
  // An open position missing from this page would read as a settled market.
  const positions = new URL("/v2/positions", DATA_API);
  positions.searchParams.set("user", wallet);
  positions.searchParams.set("limit", "1000");
  const [acts, pos] = await Promise.all([getJson(activity, signal), getJson(positions, signal)]);
  return scoreLedger(
    acts.map(a => ({ conditionId: a.condition_id, type: a.type, side: a.side, usdcSize: a.usdc_size })),
    pos.map(p => ({ conditionId: p.condition_id, curPrice: p.current_price })),
  );
}

// Cached scorer: a wallet's record barely moves minute to minute, and the copy
// path must not add a round trip per trade.
export function createWalletScorer({ ttlMs = 10 * 60_000, max = 500 } = {}) {
  const cache = new Map();
  return {
    async get(wallet) {
      const key = String(wallet).toLowerCase();
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.score;
      const score = await scoreWallet(key);
      cache.delete(key);
      cache.set(key, { score, at: Date.now() });
      if (cache.size > max) cache.delete(cache.keys().next().value);
      return score;
    },
    peek(wallet) { return cache.get(String(wallet).toLowerCase())?.score ?? null; },
    get size() { return cache.size; },
  };
}
