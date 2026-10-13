import { createMarketStream } from "./lib/market-stream.js";
import { createSettlementMonitor } from "./lib/settlement.js";
import { createCopyTrader } from "./lib/trader.js";
import { createRiskGuard } from "./lib/risk.js";
import { createWalletScorer } from "./lib/whale-score.js";
import { createExchange, createBankroll } from "./lib/exchange.js";
import { traderReport } from "./lib/trader-stats.js";

const PORT = Number(process.env.PORT) || 8777;
const MAX_BUFFER = 1000;
// Settlement is finalized-only, so a fill trails its stream event by minutes.
const MATCH_WINDOW_SECONDS = 300;
const QUOTE_WATCH_TTL_MS = 5 * 60_000;
const HEALTH_INTERVAL_MS = 1000;
const KEEPALIVE_MS = 15_000;

const DEFAULT_MIN_AMOUNT = 10_000;
let minAmount = Number(process.env.MIN_AMOUNT) > 0 ? Number(process.env.MIN_AMOUNT) : DEFAULT_MIN_AMOUNT;
const getMinAmount = () => minAmount;

// Discovery scope. Subscribing to every open market (~345k tokens) makes the
// public socket drop the connection as a slow consumer, delivering no trades at
// all; this floor keeps the subscription set tradable-sized. Reported in health.
const MIN_VOLUME = Number(process.env.MIN_VOLUME) >= 0 ? Number(process.env.MIN_VOLUME) : 10_000;

// ---- copy trader ---------------------------------------------------------
// COPY_ENABLED arms the engine; COPY_LIVE is a second, separate switch that
// sends real orders. Both must be set on purpose: paper mode runs the identical
// decision path and logs what it would have done, which is how you measure edge
// before paying for it.
const COPY_ENABLED = process.env.COPY_ENABLED === "1";
const COPY_LIVE = process.env.COPY_LIVE === "1";
const num = (name, fallback) => (Number.isFinite(Number(process.env[name])) && process.env[name] !== "" ? Number(process.env[name]) : fallback);
const tradeLog = [];
let trader = null;

// ---- retained feed -------------------------------------------------------
// Insertion order is detection order; pruning drops the oldest detected row.
const trades = new Map();
// transactionHash:asset:side -> Set(id). One taker aggregate can settle several
// stream legs, so every leg sharing the hash inherits the same wallet.
const byTx = new Map();
const clients = new Set();
const watchedAssets = new Map();

const txKey = (hash, asset, side) => `${String(hash).toLowerCase()}:${asset}:${side}`;

function indexTrade(trade) {
  if (!trade.transactionHash) return;
  const key = txKey(trade.transactionHash, trade.asset, trade.side);
  let ids = byTx.get(key);
  if (!ids) byTx.set(key, ids = new Set());
  ids.add(trade.id);
}

function forget(id) {
  const trade = trades.get(id);
  trades.delete(id);
  if (!trade?.transactionHash) return;
  const key = txKey(trade.transactionHash, trade.asset, trade.side);
  const ids = byTx.get(key);
  if (!ids) return;
  ids.delete(id);
  if (!ids.size) byTx.delete(key);
}

function retain(trade) {
  trades.set(trade.id, trade);
  indexTrade(trade);
  while (trades.size > MAX_BUFFER) forget(trades.keys().next().value);
}

// ---- SSE delivery --------------------------------------------------------
function send(client, event, data) {
  try {
    client.controller.enqueue(client.encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  } catch {
    drop(client);
  }
}

function drop(client) {
  if (!clients.delete(client)) return;
  clearInterval(client.keepalive);
  try { client.controller.close(); } catch { /* Already closed by the peer. */ }
}

function broadcast(event, data) {
  for (const client of clients) send(client, event, data);
}

// ---- health --------------------------------------------------------------
function snapshotHealth() {
  const market = stream.getHealth();
  const settlementHealth = settlement.getHealth();
  const gaps = [market.gap, settlementHealth.gap].filter(gap => gap?.active);
  const since = gaps.map(gap => gap.since).filter(Number.isFinite);
  // Current gap state and the session's gap history are separate facts. A source
  // that recovered is live now, but the trades missed while it was down are gone,
  // so the count of interruptions is kept for the life of the process.
  const ended = [market.gap.lastOutageEnd, settlementHealth.lastOutageEnd].filter(Number.isFinite);
  const outages = {
    market: market.gap.outageCount || 0,
    settlement: settlementHealth.outageCount || 0,
    lastEndedAt: ended.length ? Math.max(...ended) : null,
  };
  outages.total = outages.market + outages.settlement;
  return {
    now: Date.now(),
    minAmount,
    outages,
    market: market.market,
    discovery: market.discovery,
    settlement: settlementHealth,
    gap: gaps.length
      ? {
          active: true,
          since: since.length ? Math.min(...since) : null,
          message: gaps.map(gap => gap.message).filter(Boolean).join(" · ") || "Source delivery interrupted",
        }
      : {
          active: false,
          since: null,
          message: "No active gap reported. Coverage starts when this process starts; neither source replays earlier history.",
        },
  };
}

let healthDirty = false;
const markHealthDirty = () => { healthDirty = true; };
setInterval(() => {
  if (!healthDirty || !clients.size) return;
  healthDirty = false;
  broadcast("health", snapshotHealth());
}, HEALTH_INTERVAL_MS);

// ---- detection sources ---------------------------------------------------
const stream = createMarketStream({
  getMinAmount,
  minVolume: MIN_VOLUME,
  onHealth: markHealthDirty,
  onTrade(trade) {
    retain(trade);
    broadcast("trade", trade);
    markHealthDirty();
  },
  onQuote(quote) {
    const requestedAt = watchedAssets.get(quote.asset);
    if (requestedAt === undefined) return;
    if (Date.now() - requestedAt > QUOTE_WATCH_TTL_MS) { watchedAssets.delete(quote.asset); return; }
    broadcast("quote", { ...quote, connected: true });
  },
});

// A settlement fill is the taker aggregate. Attribute it to the stream legs
// that share its transaction hash; only fall back to value matching when the
// public stream event carried no hash at all.
function attributionTargets(fill) {
  const exact = byTx.get(txKey(fill.transactionHash, fill.asset, fill.side));
  const matched = [];
  for (const id of exact || []) {
    const trade = trades.get(id);
    if (trade && trade.source === "stream") matched.push(trade);
  }
  if (matched.length) return matched;
  for (const trade of trades.values()) {
    if (trade.source !== "stream" || trade.transactionHash || trade.proxyWallet) continue;
    if (trade.asset !== fill.asset || trade.side !== fill.side) continue;
    if (Math.abs(trade.timestamp - fill.timestamp) > MATCH_WINDOW_SECONDS) continue;
    if (Math.abs(trade.price - fill.price) > 0.005) continue;
    if (Math.abs(trade.size - fill.size) > Math.max(1, fill.size * 0.005)) continue;
    return [trade];
  }
  return [];
}

// Assets outside the subscribed scope have no local metadata. Resolve them from
// Gamma once per asset and re-publish the row under the same id.
const metadata = new Map();

async function enrich(id, asset) {
  if (!metadata.has(asset)) {
    metadata.set(asset, (async () => {
      try {
        const url = new URL("https://gamma-api.polymarket.com/markets");
        url.searchParams.set("clob_token_ids", asset);
        const response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
        if (!response.ok) throw new Error(`Gamma HTTP ${response.status}`);
        const [market] = await response.json();
        if (!market) return null;
        const parse = value => { try { const p = JSON.parse(value); return Array.isArray(p) ? p : []; } catch { return []; } };
        const index = parse(market.clobTokenIds).indexOf(asset);
        return {
          conditionId: String(market.conditionId || ""),
          title: String(market.question || ""),
          slug: String(market.slug || ""),
          eventSlug: String(market.events?.[0]?.slug || ""),
          outcome: String(parse(market.outcomes)[index] ?? ""),
          icon: String(market.icon || ""),
          closed: market.closed === true,
        };
      } catch {
        // Leave the row unenriched rather than asserting metadata we do not have.
        metadata.delete(asset);
        return null;
      }
    })());
  }
  const resolved = await metadata.get(asset);
  const trade = trades.get(id);
  if (!resolved || !trade) return;
  const updated = { ...trade, ...resolved };
  retain(updated);
  broadcast("trade", updated);
}

const settlement = createSettlementMonitor({
  getMinAmount,
  onHealth: markHealthDirty,
  onFill(fill) {
    const targets = attributionTargets(fill);
    if (targets.length) {
      for (const trade of targets) {
        const updated = {
          ...trade,
          proxyWallet: fill.proxyWallet,
          attribution: "identified",
          settlement: "confirmed",
          transactionHash: fill.transactionHash,
          blockNumber: fill.blockNumber,
          blockHash: fill.blockHash,
          finality: fill.finality,
          settledAt: fill.detectedAt,
        };
        retain(updated);
        broadcast("trade", updated);
        // Entry only ever fires here: this is the first moment the wallet is known.
        void trader?.onTrade(updated);
      }
    } else {
      // No stream leg matched: the socket never delivered this fill, so publish
      // the settlement record itself rather than dropping a confirmed trade.
      const trade = {
        title: "", slug: "", eventSlug: "", outcome: "", icon: "", conditionId: "",
        ...(stream.getMarket(fill.asset) || {}),
        ...fill,
        amount: undefined,
      };
      retain(trade);
      broadcast("trade", trade);
      void trader?.onTrade(trade);
      // The row is published before metadata resolves; a fill can land in a
      // market outside the subscribed scope, so enrich it without holding it back.
      if (!trade.title) void enrich(trade.id, fill.asset);
    }
    markHealthDirty();
  },
});

// ---- copy trader wiring --------------------------------------------------
// Mid price from the live book. Sizing and stops must use the CURRENT price,
// not the whale's fill: by attribution time the price has moved, often because
// their order consumed the liquidity we are about to buy into.
function currentPrice(asset) {
  const quote = stream.getQuote(asset);
  if (!quote) return null;
  const { bid, ask } = quote;
  if (Number.isFinite(bid) && Number.isFinite(ask)) return (bid + ask) / 2;
  return Number.isFinite(ask) ? ask : Number.isFinite(bid) ? bid : null;
}

async function startTrader() {
  if (!COPY_ENABLED) return;
  const wallet = process.env.POLYMARKET_DEPOSIT_WALLET || "";
  const risk = createRiskGuard({
    maxOpenPositions: num("COPY_MAX_POSITIONS", 10),
    maxTotalExposureUsd: num("COPY_MAX_EXPOSURE_USD", 250),
    maxDailyLossUsd: num("COPY_MAX_DAILY_LOSS_USD", 100),
    maxOrdersPerHour: num("COPY_MAX_ORDERS_PER_HOUR", 30),
    maxPerMarketUsd: num("COPY_MAX_PER_MARKET_USD", 50),
  });
  let client = {
    async estimateMarketPrice() { throw new Error("exchange not configured"); },
    async placeMarketOrder() { throw new Error("exchange not configured"); },
  };
  let getBankrollUsd = async () => num("COPY_PAPER_BANKROLL_USD", 1000);
  if (COPY_LIVE) {
    // Live mode refuses to start without real credentials rather than silently
    // degrading to paper, which would look like it was trading when it was not.
    client = await createExchange({ sessionKey: process.env.POLYMARKET_SESSION_KEY, wallet });
    getBankrollUsd = createBankroll(wallet);
    const bankroll = await getBankrollUsd();
    if (!bankroll) throw new Error("Live mode requires a readable account balance; /value returned 0");
    console.log(`Copy trader LIVE · bankroll $${bankroll.toFixed(2)} · session key ${String(process.env.POLYMARKET_SESSION_KEY).slice(0, 6)}…`);
  } else {
    console.log("Copy trader PAPER · no orders will be sent");
  }
  trader = createCopyTrader({
    client,
    scorer: createWalletScorer(),
    risk,
    getBankrollUsd,
    getPrice: currentPrice,
    live: COPY_LIVE,
    config: {
      minDecided: num("COPY_MIN_SETTLED", 20),
      minRoi: num("COPY_MIN_ROI", 0.05),
      minWinRate: num("COPY_MIN_WIN_RATE", 0.5),
      stopLossPct: num("COPY_STOP_LOSS_PCT", 0.25),
      takeProfitPct: process.env.COPY_TAKE_PROFIT_PCT ? Number(process.env.COPY_TAKE_PROFIT_PCT) : null,
      slippagePct: num("COPY_SLIPPAGE_PCT", 0.02),
    },
    sizing: {
      kellyFraction: num("COPY_KELLY_FRACTION", 0.25),
      maxTradeUsd: num("COPY_MAX_TRADE_USD", 25),
      maxBankrollFraction: num("COPY_MAX_BANKROLL_FRACTION", 0.02),
      whaleFraction: num("COPY_WHALE_FRACTION", 0.002),
      minOrderUsd: num("COPY_MIN_ORDER_USD", 5),
    },
    onEvent(event) {
      tradeLog.push(event);
      if (tradeLog.length > 500) tradeLog.shift();
      if (event.type !== "skip") console.log(`[copy] ${event.type}`, JSON.stringify(event));
      broadcast("copy", event);
    },
  });
  trader.start();
}

// Trader reports page every position a wallet holds, which is slow for large
// accounts, so a reload within a couple of minutes reuses the last report.
const REPORT_TTL_MS = 2 * 60_000;
const reports = new Map();

async function cachedReport(query) {
  const key = query.trim().toLowerCase();
  const hit = reports.get(key);
  if (hit && Date.now() - hit.at < REPORT_TTL_MS) return hit.report;
  const report = await traderReport(query);
  for (const [k, v] of reports) if (Date.now() - v.at >= REPORT_TTL_MS) reports.delete(k);
  reports.set(key, { at: Date.now(), report });
  return report;
}

// ---- HTTP ----------------------------------------------------------------
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const server = Bun.serve({
  port: PORT,
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/api/events") {
      const encoder = new TextEncoder();
      let client;
      const body = new ReadableStream({
        start(controller) {
          client = { controller, encoder, keepalive: null };
          clients.add(client);
          client.keepalive = setInterval(() => {
            try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { drop(client); }
          }, KEEPALIVE_MS);
          send(client, "snapshot", { trades: [...trades.values()], health: snapshotHealth() });
        },
        cancel() { drop(client); },
      });
      request.signal.addEventListener("abort", () => drop(client));
      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store, no-transform",
          connection: "keep-alive",
        },
      });
    }

    if (url.pathname === "/api/config") {
      if (request.method !== "POST") return json({ error: "Use POST" }, 405);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
      const requested = Number(payload?.minAmount);
      if (!Number.isFinite(requested) || requested < 1) return json({ error: "minAmount must be a number of at least 1" }, 400);
      // One shared detection floor: a lower floor only captures future events.
      minAmount = requested;
      markHealthDirty();
      return json({ minAmount });
    }

    if (url.pathname === "/api/bot") {
      if (!trader) return json({ enabled: false, note: "Set COPY_ENABLED=1 to arm the copy trader." });
      if (request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
        // The kill switch must work even if everything else is misbehaving.
        if (body?.action === "halt") { trader.stop(); return json({ ...trader.state, halted: true }); }
        if (body?.action === "resume") { trader.start(); return json(trader.state); }
        return json({ error: "action must be halt or resume" }, 400);
      }
      return json({ enabled: true, ...trader.state, positions: trader.positions, log: tradeLog.slice(-50) });
    }

    if (url.pathname === "/api/quote") {
      const asset = url.searchParams.get("asset") || "";
      if (!/^\d+$/.test(asset)) return json({ error: "asset must be a numeric token id" }, 400);
      watchedAssets.set(asset, Date.now());
      const quote = stream.getQuote(asset);
      if (!quote) {
        // A settlement fill can land in a market below the discovery floor, so it
        // is never subscribed and retrying can never produce a book. Say which
        // case this is rather than inviting a refresh that cannot succeed.
        const subscribed = Boolean(stream.getMarket(asset));
        return json({
          error: subscribed
            ? "No book has been received for this asset yet on the current connection."
            : `This market sits below the $${MIN_VOLUME.toLocaleString()} discovery volume floor, so it is not subscribed and no live book is available.`,
          retryable: subscribed,
        }, 404);
      }
      return json(quote);
    }

    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405);
    if (url.pathname === "/api/trader") {
      try {
        return json(await cachedReport(url.searchParams.get("q") || ""));
      } catch (error) {
        if (error.candidates) return json({ error: error.message, candidates: error.candidates }, 409);
        return json({ error: error.message || "Lookup failed" }, error.status >= 400 ? error.status : 502);
      }
    }

    if (url.pathname === "/trader" || url.pathname === "/trader.html") {
      return new Response(Bun.file(new URL("./trader.html", import.meta.url)), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(Bun.file(new URL("./index.html", import.meta.url)), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`Whale Watch listening on http://localhost:${server.port}`);
console.log(`Detection floor $${minAmount.toLocaleString()} · coverage begins now; neither source replays earlier history.`);

void stream.start().catch(error => console.error("Market discovery failed:", error?.message || error));
settlement.start();
void startTrader().catch(error => {
  console.error("Copy trader failed to start:", error?.message || error);
  trader = null;
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    for (const client of [...clients]) drop(client);
    trader?.stop();
    stream.stop();
    await settlement.stop();
    await server.stop(true);
    process.exit(0);
  });
}
