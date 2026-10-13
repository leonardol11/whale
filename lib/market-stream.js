const GAMMA_URL = "https://gamma-api.polymarket.com/markets/keyset";
const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const REFRESH_MS = 5 * 60_000;
const MAX_ASSETS = 500_000;
const SHARD_SIZE = 2_500;
// One subscribe message carrying thousands of assets (each asking for a book
// dump) overflows the server's outbound buffer for this connection and it
// closes us with "1013 slow consumer". Reconnecting resends the same burst, so
// the feed never recovers. Subscriptions go out in paced batches instead.
const SUBSCRIBE_CHUNK = 250;
const SUBSCRIBE_INTERVAL_MS = 250;
const RECENT_LIMIT = 10_000;

function array(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  const milliseconds = number < 1e12 ? number * 1000 : number;
  return milliseconds <= 8.64e15 ? milliseconds : null;
}

export function normalizeMarket(market) {
  if (!market || market.closed === true || market.active !== true || market.enableOrderBook !== true) return [];
  const assets = array(market.clobTokenIds);
  const outcomes = array(market.outcomes);
  const event = array(market.events)[0];
  const conditionId = String(market.conditionId || "");
  if (!conditionId) return [];
  return assets.flatMap((asset, index) => {
    if (typeof asset !== "string" || !/^\d+$/.test(asset)) return [];
    return [{
      asset,
      conditionId,
      title: String(market.question || ""),
      slug: String(market.slug || ""),
      eventSlug: String(event?.slug || ""),
      outcome: String(outcomes[index] || ""),
      icon: String(market.icon || event?.icon || ""),
      closed: false,
    }];
  });
}

export function normalizeTradeEvent(event) {
  const asset = event?.asset_id;
  const size = Number(event?.size);
  const price = Number(event?.price);
  const timestamp = normalizeTimestamp(event?.timestamp);
  const side = event?.side;
  if (typeof asset !== "string" || !/^\d+$/.test(asset) || !timestamp ||
      !Number.isFinite(size) || size <= 0 || !Number.isFinite(price) || price <= 0 || price > 1 ||
      (side !== "BUY" && side !== "SELL") || !Number.isFinite(price * size)) return null;
  const transactionHash = typeof event.transaction_hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(event.transaction_hash)
    ? event.transaction_hash : null;
  return { asset, size, price, timestamp: timestamp / 1000, side, transactionHash };
}

function quotePrice(value) {
  if (value === null || value === undefined || value === "") return null;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 && price <= 1 ? price : null;
}

export function bookTop(levels, side) {
  if (!Array.isArray(levels)) return null;
  let top = null;
  for (const level of levels) {
    const price = quotePrice(level.price);
    const size = Number(level.size);
    if (price === null || !Number.isFinite(size) || size <= 0) continue;
    if (top === null || (side === "bid" ? price > top : price < top)) top = price;
  }
  return top;
}

// The public feed has no replay cursor, per-token subscription acknowledgement,
// wallet address or unique fill ID. Identical fills must not be collapsed.
// Polymarket keeps a very large tail of open-but-untraded auto-generated markets
// (~172k conditions / ~345k tokens). Subscribing to all of them makes the public
// socket drop us as a slow consumer, so no trades arrive at all. Scoping to
// markets with real traded volume is what makes delivery possible; the floor is
// reported in health so coverage scope is never implied to be everything.
export function createMarketStream({ onTrade = () => {}, onQuote = () => {}, onHealth = () => {}, getMinAmount = () => 10_000, minVolume = 10_000 } = {}) {
  const markets = new Map();
  const conditions = new Map();
  const quotes = new Map();
  const shards = new Set();
  const assetShards = new Map();
  const recent = new Map();
  const timers = new Set();
  const session = crypto.randomUUID();
  const discovery = { status: "idle", markets: 0, lastSuccessAt: null, error: null, complete: false, pages: 0 };
  let running = false;
  let started = false;
  let startedAt = null;
  let ordinal = 0;
  let generation = 0;
  let lastMessageAt = null;
  let lastTradeAt = null;
  let streamError = null;
  let unresolvedSince = null;
  let unresolvedMessage = null;
  let outageCount = 0;
  let lastOutageStart = null;
  let lastOutageEnd = null;
  let lastOutageMessage = null;
  let discoveryPromise = null;
  let discoveryTimer = null;
  let requestController = null;
  let heartbeatTimer = null;
  let healthTimer = null;
  let nextOpenAt = 0;
  let lastDiscoveryStart = 0;
  let lifecycleRefresh = false;
  let duplicateCandidates = 0;
  let invalidTrades = 0;

  function later(callback, delay) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (running) callback();
    }, delay);
    timers.add(timer);
    return timer;
  }

  function cancel(timer) {
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(timer);
  }

  function notify() {
    if (!running || healthTimer) return;
    healthTimer = later(() => {
      healthTimer = null;
      onHealth();
    }, 250);
  }

  function gap(message, since = Date.now()) {
    if (unresolvedSince === null) {
      outageCount++;
      lastOutageStart = since;
    }
    unresolvedSince ??= since;
    unresolvedMessage = message;
    notify();
  }

  function addMarket(metadata) {
    const previous = markets.get(metadata.asset);
    if (!previous && markets.size >= MAX_ASSETS) throw new Error(`Asset safety ceiling ${MAX_ASSETS} reached; coverage is incomplete`);
    if (!previous || previous.conditionId !== metadata.conditionId) {
      if (previous) decrementCondition(previous.conditionId);
      conditions.set(metadata.conditionId, (conditions.get(metadata.conditionId) || 0) + 1);
    }
    markets.set(metadata.asset, metadata);
    discovery.markets = conditions.size;
    if (!assetShards.has(metadata.asset)) subscribeAsset(metadata.asset);
  }

  function decrementCondition(condition) {
    const remaining = (conditions.get(condition) || 1) - 1;
    if (remaining) conditions.set(condition, remaining);
    else conditions.delete(condition);
  }

  function removeAsset(asset) {
    const previous = markets.get(asset);
    if (previous) decrementCondition(previous.conditionId);
    markets.delete(asset);
    quotes.delete(asset);
    const shard = assetShards.get(asset);
    assetShards.delete(asset);
    if (!shard) return;
    shard.assets.delete(asset);
    if (shard.sent.delete(asset) && shard.ws?.readyState === 1) {
      try { shard.ws.send(JSON.stringify({ assets_ids: [asset], operation: "unsubscribe" })); }
      catch { disconnect(shard, "Unsubscribe failed"); }
    }
    if (!shard.assets.size) {
      shards.delete(shard);
      cancel(shard.reconnectTimer);
      cancel(shard.flushTimer);
      shard.ws?.close();
    }
    discovery.markets = conditions.size;
  }

  function subscribeAsset(asset) {
    let shard;
    for (const candidate of shards) {
      if (candidate.assets.size < SHARD_SIZE) { shard = candidate; break; }
    }
    if (!shard) {
      shard = { assets: new Set(), sent: new Set(), ws: null, generation: 0, attempt: 0, lastMessageAt: null, openedAt: null, reconnectTimer: null, flushTimer: null, error: null, initialized: false };
      shards.add(shard);
      scheduleOpen(shard, 0);
    }
    shard.assets.add(asset);
    assetShards.set(asset, shard);
    if (shard.ws?.readyState === 1 && !shard.flushTimer) {
      shard.flushTimer = later(() => { shard.flushTimer = null; flush(shard); }, 200);
    }
  }

  function flush(shard) {
    if (shard.ws?.readyState !== 1) return;
    const assets = [];
    for (const asset of shard.assets) {
      if (shard.sent.has(asset)) continue;
      assets.push(asset);
      if (assets.length >= SUBSCRIBE_CHUNK) break;
    }
    if (!assets.length) return;
    try {
      shard.ws.send(JSON.stringify(shard.initialized
        ? { assets_ids: assets, operation: "subscribe", custom_feature_enabled: true }
        : { assets_ids: assets, type: "market", custom_feature_enabled: true, initial_dump: true }));
      shard.initialized = true;
      for (const asset of assets) shard.sent.add(asset);
      notify();
    } catch {
      disconnect(shard, "Subscription send failed");
      return;
    }
    // Pace the remaining batches so the peer's send buffer drains between them.
    if (shard.sent.size < shard.assets.size) {
      cancel(shard.flushTimer);
      shard.flushTimer = later(() => { shard.flushTimer = null; flush(shard); }, SUBSCRIBE_INTERVAL_MS);
    }
  }

  function scheduleOpen(shard, backoff) {
    if (!running || !shards.has(shard)) return;
    const at = Math.max(Date.now() + backoff, nextOpenAt);
    nextOpenAt = at + 250;
    shard.reconnectTimer = later(() => {
      shard.reconnectTimer = null;
      open(shard);
    }, Math.max(0, at - Date.now()));
  }

  function disconnect(shard, reason) {
    if (!running || !shards.has(shard)) return;
    shard.error = reason;
    streamError = reason;
    if (shard.sent.size) gap(`${reason}; market websocket has no replay and trades may have been missed`, shard.lastMessageAt || shard.openedAt || Date.now());
    shard.sent.clear();
    shard.lastMessageAt = null;
    const socket = shard.ws;
    shard.ws = null;
    socket?.close();
    cancel(shard.flushTimer);
    shard.flushTimer = null;
    if (!shard.reconnectTimer) {
      const backoff = Math.min(30_000, 1000 * 2 ** Math.min(shard.attempt++, 5));
      scheduleOpen(shard, backoff + Math.random() * backoff * 0.25);
    }
    notify();
  }

  function open(shard) {
    if (!running || !shards.has(shard) || !shard.assets.size) return;
    let socket;
    try { socket = new WebSocket(WS_URL); }
    catch (error) { disconnect(shard, `Websocket startup failed: ${error.message}`); return; }
    shard.ws = socket;
    shard.generation = ++generation;
    shard.initialized = false;
    shard.openedAt = Date.now();
    shard.lastMessageAt = null;
    socket.onopen = () => {
      if (!running || shard.ws !== socket) { socket.close(); return; }
      shard.openedAt = Date.now();
      flush(shard);
      notify();
    };
    socket.onmessage = ({ data }) => {
      if (!running || shard.ws !== socket) return;
      const now = Date.now();
      shard.lastMessageAt = now;
      lastMessageAt = now;
      shard.error = null;
      if (now - shard.openedAt > 30_000) shard.attempt = 0;
      if (data === "PONG") { notify(); return; }
      if (typeof data !== "string") return;
      let payload;
      try { payload = JSON.parse(data); }
      catch {
        streamError = "Unrecognized websocket payload";
        gap("Unrecognized websocket payload; feed data could not be decoded");
        return;
      }
      const events = Array.isArray(payload) ? payload : [payload];
      for (const event of events) {
        if (!event || typeof event !== "object") continue;
        ingest(event, shard, now);
      }
      notify();
    };
    socket.onerror = () => {
      if (shard.ws === socket) disconnect(shard, "Market websocket connection error");
    };
    socket.onclose = ({ code, reason }) => {
      if (shard.ws === socket) disconnect(shard, `Market websocket closed (${code}${reason ? `: ${reason}` : ""})`);
    };
  }

  function updateQuote(asset, bid, ask, timestamp, receivedAt) {
    if (!markets.has(asset) || timestamp === null) return;
    const previous = quotes.get(asset);
    if (previous && previous.timestamp > timestamp) return;
    const quote = { asset, bid, ask, timestamp, receivedAt };
    quotes.set(asset, quote);
    onQuote(quote);
  }

  function ingest(event, shard, now) {
    const type = event.event_type;
    if (type === "book") {
      updateQuote(event.asset_id, bookTop(event.bids, "bid"), bookTop(event.asks, "ask"), normalizeTimestamp(event.timestamp), now);
    } else if (type === "best_bid_ask") {
      updateQuote(event.asset_id, quotePrice(event.best_bid), quotePrice(event.best_ask), normalizeTimestamp(event.timestamp), now);
    } else if (type === "price_change") {
      const timestamp = normalizeTimestamp(event.timestamp);
      for (const change of Array.isArray(event.price_changes) ? event.price_changes : []) {
        // Only explicit best prices are top-of-book; a changed level is not.
        if (!("best_bid" in change) || !("best_ask" in change)) continue;
        updateQuote(change.asset_id, quotePrice(change.best_bid), quotePrice(change.best_ask), timestamp, now);
      }
    } else if (type === "last_trade_price") {
      const trade = normalizeTradeEvent(event);
      if (!trade) { invalidTrades++; return; }
      const metadata = markets.get(trade.asset);
      if (!metadata) return;
      lastTradeAt = now;
      const minimum = Number(getMinAmount());
      if (!Number.isFinite(minimum) || minimum < 1 || trade.price * trade.size < minimum) return;
      const fingerprint = `${trade.transactionHash?.toLowerCase() || "no-tx"}:${trade.asset}:${trade.side}:${trade.price}:${trade.size}:${trade.timestamp}`;
      const prior = recent.get(fingerprint);
      const id = `market:${fingerprint}:${session}:${++ordinal}`;
      const possibleDuplicate = Boolean(prior && prior.generation !== shard.generation);
      recent.delete(fingerprint);
      recent.set(fingerprint, { id, generation: shard.generation, at: now });
      if (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value);
      if (possibleDuplicate) duplicateCandidates++;
      onTrade({
        ...metadata, ...trade, id, detectedAt: now, source: "stream",
        proxyWallet: null, attribution: "pending", settlement: "pending",
        ...(possibleDuplicate ? { possibleDuplicate: true, duplicateOf: prior.id } : {}),
      });
    } else if (type === "new_market") {
      const assets = array(event.assets_ids);
      const outcomes = array(event.outcomes);
      if (event.market && assets.length) {
        for (let index = 0; index < assets.length; index++) {
          const asset = assets[index];
          if (typeof asset !== "string" || !/^\d+$/.test(asset)) continue;
          try {
            addMarket({ asset, conditionId: String(event.market), title: String(event.question || ""), slug: String(event.slug || ""), eventSlug: "", outcome: String(outcomes[index] || ""), icon: String(event.icon || ""), closed: false });
          } catch (error) { discovery.error = error.message; discovery.complete = false; }
        }
      }
      requestDiscovery();
    } else if (type === "market_resolved") {
      // Lifecycle messages may omit assets; condition matching still removes them.
      const assets = new Set(array(event.assets_ids));
      for (const [asset, metadata] of markets) {
        if (assets.has(asset) || (event.market && metadata.conditionId === event.market)) removeAsset(asset);
      }
      requestDiscovery();
    } else if (event.error || type === "error") {
      disconnect(shard, `Market subscription rejected: ${String(event.error || event.message || "unknown error")}`);
    }
  }

  function requestDiscovery() {
    lifecycleRefresh = true;
    if (discoveryPromise) return;
    scheduleDiscovery(Math.max(0, 30_000 - (Date.now() - lastDiscoveryStart)));
  }

  function scheduleDiscovery(delay) {
    cancel(discoveryTimer);
    discoveryTimer = later(() => { discoveryTimer = null; void discover(); }, delay);
  }

  async function discover() {
    if (!running || discoveryPromise) return discoveryPromise;
    lifecycleRefresh = false;
    lastDiscoveryStart = Date.now();
    discovery.status = "discovering";
    discovery.pages = 0;
    notify();
    discoveryPromise = (async () => {
      const seen = new Set();
      const cursors = new Set();
      let cursor = null;
      try {
        do {
          if (!running) return;
          const url = new URL(GAMMA_URL);
          url.searchParams.set("closed", "false");
          url.searchParams.set("limit", "100");
          if (Number.isFinite(minVolume) && minVolume > 0) url.searchParams.set("volume_num_min", String(minVolume));
          if (cursor !== null) url.searchParams.set("after_cursor", cursor);
          requestController = new AbortController();
          const timeout = setTimeout(() => requestController?.abort(), 20_000);
          let payload;
          try {
            const response = await fetch(url, { signal: requestController.signal, headers: { Accept: "application/json" } });
            if (!response.ok) throw new Error(`Gamma discovery HTTP ${response.status}`);
            payload = await response.json();
          } finally {
            clearTimeout(timeout);
            requestController = null;
          }
          if (!running) return;
          // Gamma omits next_cursor entirely on the final page, so its absence is
          // end-of-pagination, not a malformed response. The cursor type is still
          // validated below when one is present.
          if (!payload || !Array.isArray(payload.markets)) throw new Error("Gamma keyset returned an unrecognized page; coverage is unknown");
          discovery.pages++;
          for (const market of payload.markets) {
            const normalized = normalizeMarket(market);
            // An active market that has not been deployed yet carries no condition
            // and no CLOB tokens, so it has no asset that can trade and cannot be
            // missed coverage. Only tokens that exist but fail to normalize mean
            // the traversal actually lost a tradable asset.
            if (market.active === true && market.enableOrderBook === true && market.closed !== true &&
                !normalized.length && array(market.clobTokenIds).length) {
              throw new Error(`Active market ${market.id || "unknown"} declares CLOB tokens that could not be read; coverage is incomplete`);
            }
            for (const metadata of normalized) {
              seen.add(metadata.asset);
              addMarket(metadata);
            }
          }
          const next = payload.next_cursor;
          if (next !== null && next !== undefined && next !== "" && typeof next !== "string") throw new Error("Invalid Gamma pagination cursor");
          cursor = next || null;
          if (cursor !== null) {
            if (cursors.has(cursor)) throw new Error("Gamma repeated its pagination cursor; coverage is incomplete");
            cursors.add(cursor);
            // 6.7 requests/sec, comfortably below Gamma /markets 300/10sec.
            await new Promise(resolve => setTimeout(resolve, 150));
          }
          notify();
        } while (cursor !== null && running);
        if (!running) return;
        // Remove old assets only after the entire traversal succeeds. A partial
        // or rate-limited scan must never destroy existing subscriptions.
        for (const asset of markets.keys()) if (!seen.has(asset)) removeAsset(asset);
        discovery.lastSuccessAt = Date.now();
        discovery.complete = true;
        discovery.status = "complete";
        discovery.error = null;
      } catch (error) {
        if (!running) return;
        discovery.complete = false;
        discovery.status = "error";
        discovery.error = String(error?.message || error);
      } finally {
        discoveryPromise = null;
        if (running) {
          scheduleDiscovery(discovery.error ? 30_000 : lifecycleRefresh ? 30_000 : REFRESH_MS);
          notify();
        }
      }
    })();
    return discoveryPromise;
  }

  function heartbeat() {
    const now = Date.now();
    for (const shard of shards) {
      const socket = shard.ws;
      if (!socket) continue;
      if (now - (shard.lastMessageAt || shard.openedAt) > 35_000) {
        disconnect(shard, "Market websocket stale for more than 35 seconds");
      } else if (socket.readyState === 1) {
        try { socket.send("PING"); }
        catch { disconnect(shard, "Market websocket heartbeat failed"); }
      }
    }
    for (const [key, value] of recent) {
      if (now - value.at > 10 * 60_000) recent.delete(key);
      else break;
    }
    notify();
    heartbeatTimer = later(heartbeat, 10_000);
  }

  function getHealth() {
    const now = Date.now();
    let connected = 0;
    let subscribedAssets = 0;
    let responsive = 0;
    let connectionError = null;
    for (const shard of shards) {
      if (shard.ws?.readyState === 1) {
        connected++;
        subscribedAssets += shard.sent.size;
        if (shard.lastMessageAt && now - shard.lastMessageAt <= 35_000) responsive++;
      }
      connectionError ||= shard.error;
    }
    const current = discovery.complete && discovery.lastSuccessAt !== null && now - discovery.lastSuccessAt <= REFRESH_MS * 2;
    const covered = current && markets.size > 0 && connected === shards.size && responsive === shards.size && subscribedAssets === markets.size;
    // Coverage is re-established, so current status reports current health again.
    // The interruption stays on the session record below: the public stream has
    // no replay, so whatever was missed during it is not recoverable.
    if (covered && unresolvedSince !== null) {
      lastOutageEnd = now;
      lastOutageMessage = unresolvedMessage;
      unresolvedSince = null;
      unresolvedMessage = null;
    }
    let status = "connecting";
    if (!running) status = "offline";
    else if (covered) status = "live";
    else if (discovery.error || connectionError || (startedAt && now - startedAt > 35_000) || discovery.lastSuccessAt) status = connected ? "degraded" : "offline";
    const coveragePending = running && !covered;
    return {
      market: {
        status, connected, totalConnections: shards.size, subscribedAssets, discoveredAssets: markets.size,
        lastMessageAt, lastTradeAt, error: connectionError || (covered ? null : streamError),
        responsiveConnections: responsive, subscriptionAssurance: "requested; public protocol has no per-asset acknowledgement",
        possibleDuplicates: duplicateCandidates, invalidTrades, historyReplay: false,
      },
      discovery: { ...discovery, current, markets: conditions.size, maxAssets: MAX_ASSETS, minVolume },
      gap: {
        active: Boolean(unresolvedSince || coveragePending), since: unresolvedSince || (coveragePending ? startedAt : null),
        message: unresolvedMessage || (coveragePending ? "Full active-market coverage is not yet established; the public stream cannot replay missed trades" : null),
        unresolved: Boolean(unresolvedSince), historyReplay: false,
        outageCount, lastOutageStart, lastOutageEnd, lastOutageMessage,
      },
    };
  }

  return {
    async start() {
      if (started) return;
      started = true;
      running = true;
      startedAt = Date.now();
      heartbeatTimer = later(heartbeat, 10_000);
      notify();
      // Discovery runs incrementally: first-page subscriptions open immediately,
      // while start remains awaitable for the first complete traversal/failure.
      await discover();
    },
    stop() {
      if (!running) return;
      running = false;
      requestController?.abort();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      healthTimer = discoveryTimer = heartbeatTimer = null;
      for (const shard of shards) { shard.ws?.close(); shard.sent.clear(); shard.ws = null; }
      quotes.clear();
      recent.clear();
      onHealth();
    },
    getMarket(asset) { return markets.get(String(asset)) || null; },
    getQuote(asset) {
      const quote = quotes.get(String(asset));
      if (!quote) return null;
      const shard = assetShards.get(String(asset));
      return { ...quote, connected: Boolean(running && shard?.ws?.readyState === 1 && shard.lastMessageAt && Date.now() - shard.lastMessageAt <= 35_000) };
    },
    getHealth,
  };
}
