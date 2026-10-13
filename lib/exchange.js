// Adapter from Polymarket's SDK to the small client interface trader.js needs.
// The SDK is imported lazily so the dashboard, sizing, risk and trader logic all
// run (and test) without it installed.
//
// Auth uses a SESSION KEY, never the deposit wallet's own key. A session key can
// place CLOB orders but cannot withdraw funds, and can be revoked. Nothing here
// should ever be handed POLYMARKET_PRIVATE_KEY; that key is used once, by
// scripts/authorize-session-key.js, and never by the running bot.

const DATA_API = "https://data-api.polymarket.com";

export async function createExchange({ sessionKey, wallet } = {}) {
  if (!sessionKey || !/^0x[0-9a-fA-F]{64}$/.test(sessionKey)) {
    throw new Error("POLYMARKET_SESSION_KEY must be a 0x-prefixed 32-byte private key. Run: bun scripts/authorize-session-key.js");
  }
  if (!wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
    throw new Error("POLYMARKET_DEPOSIT_WALLET must be your Polymarket deposit wallet address");
  }
  // Computed specifiers: the SDK is an optional dependency, so bundlers must not
  // try to resolve it when it is absent.
  const SDK = "@polymarket/client";
  let sdk;
  try {
    sdk = await import(/* @vite-ignore */ SDK);
  } catch {
    throw new Error("@polymarket/client is not installed. Run: bun add @polymarket/client");
  }
  const { createSecureClient } = sdk;
  const signer = sdk.privateKey
    ? sdk.privateKey(sessionKey)
    : (await import(/* @vite-ignore */ `${SDK}/viem`)).privateKey(sessionKey);
  const client = await createSecureClient({ signer, wallet });

  return {
    raw: client,
    async estimateMarketPrice({ tokenId, side, amount, orderType }) {
      return await client.estimateMarketPrice({ tokenId, side, amount, orderType });
    },
    async placeMarketOrder(args) {
      return await client.placeMarketOrder(args);
    },
    async cancelAll() { return await client.cancelAll(); },
  };
}

// Account value in USD, used as the Kelly bankroll. Read from the public data
// API rather than tracked locally, so deposits and withdrawals are picked up and
// a bookkeeping bug cannot silently inflate position sizes.
export function createBankroll(wallet, { ttlMs = 60_000, floorUsd = 0 } = {}) {
  let cached = null;
  let at = 0;
  return async function getBankrollUsd() {
    if (cached !== null && Date.now() - at < ttlMs) return cached;
    try {
      const url = new URL("/value", DATA_API);
      url.searchParams.set("user", wallet);
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const value = Number(Array.isArray(body) ? body[0]?.value : body?.value);
      if (!Number.isFinite(value) || value < 0) throw new Error("unexpected /value response");
      cached = value;
      at = Date.now();
      return cached;
    } catch {
      // Never guess a bankroll: an unknown balance sizes nothing.
      if (cached !== null) return cached;
      return floorUsd;
    }
  };
}
