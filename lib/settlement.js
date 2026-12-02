import { decodeEventLog, parseAbiItem, toEventSelector } from 'viem';

// Official ctf-exchange-v2 deployment and Trading event ABI (Polygon, chain 137).
// Only OrdersMatched represents the taker's aggregate: OrderFilled also contains
// individual maker legs and a duplicate aggregate, including mint/merge matches.
export const V2_EXCHANGES = [
  '0xE111180000d2663C0091e4f400237545B87B996B',
  '0xe2222d279d744050d28e00520010520000310F59',
];
export const ORDERS_MATCHED = parseAbiItem('event OrdersMatched(bytes32 indexed takerOrderHash, address indexed takerOrderMaker, uint8 side, uint256 tokenId, uint256 makerAmountFilled, uint256 takerAmountFilled)');
const MATCHED_TOPIC = toEventSelector(ORDERS_MATCHED);
const PUBLIC_RPCS = [
  ['publicnode', 'https://polygon-bor-rpc.publicnode.com'],
  ['drpc', 'https://polygon.drpc.org'],
  ['tenderly', 'https://gateway.tenderly.co/public/polygon'],
];
const hex = (number) => `0x${number.toString(16)}`;
const now = () => Date.now();

export function normalizeSettlementLog(log, block) {
  if (log.removed) throw new Error('Finalized log was removed; ingestion stopped without skipping it');
  if (!V2_EXCHANGES.some(address => address.toLowerCase() === log.address?.toLowerCase())) throw new Error('Unexpected exchange address');
  if (!block?.hash || block.hash.toLowerCase() !== log.blockHash?.toLowerCase()) throw new Error('Block hash differs from finalized event');
  const { args } = decodeEventLog({ abi: [ORDERS_MATCHED], data: log.data, topics: log.topics, strict: true });
  if (args.side !== 0 && args.side !== 1) throw new Error('Unknown settlement order side');
  const buy = args.side === 0;
  const shares = buy ? args.takerAmountFilled : args.makerAmountFilled;
  const collateral = buy ? args.makerAmountFilled : args.takerAmountFilled;
  if (shares <= 0n) throw new Error('Settlement aggregate has no outcome shares');
  const size = Number(shares) / 1e6;
  const amount = Number(collateral) / 1e6;
  return {
    id: `${log.transactionHash.toLowerCase()}:${Number(BigInt(log.logIndex))}`,
    asset: args.tokenId.toString(), side: buy ? 'BUY' : 'SELL', size,
    price: Number(collateral) / Number(shares), amount,
    transactionHash: log.transactionHash.toLowerCase(),
    proxyWallet: args.takerOrderMaker.toLowerCase(),
    blockNumber: Number(BigInt(log.blockNumber)), blockHash: log.blockHash,
    logIndex: Number(BigInt(log.logIndex)), timestamp: Number(BigInt(block.timestamp)),
    detectedAt: now(), settlement: 'confirmed', source: 'settlement', attribution: 'identified',
    rawShares: shares.toString(), rawCollateral: collateral.toString(),
    makerAmountFilled: args.makerAmountFilled.toString(), takerAmountFilled: args.takerAmountFilled.toString(),
    orderHash: args.takerOrderHash, exchange: log.address.toLowerCase(),
    kind: 'taker-aggregate', finality: 'polygon-finalized', decimals: 6,
  };
}

export function createSettlementMonitor({ onFill, onHealth = () => {}, getMinAmount = () => 10000 }) {
  const configured = process.env.POLYGON_RPC_URL;
  const endpoints = (configured ? [['configured', configured], ...PUBLIC_RPCS] : PUBLIC_RPCS).map(([id, url]) => ({
    id, url, available: null, failures: 0, retryAt: 0, lastSuccessAt: null, error: null, chainChecked: false,
  }));
  let running = false;
  let loopPromise = null;
  let controller = null;
  let wake = null;
  let cursor = null;
  let cursorHash = null;
  let windowSize = 50;
  let requestId = 0;
  let activeRpc = null;
  let startPromise = null;
  const seen = new Set();
  const health = {
    status: 'connecting', lastBlock: null, lastMessageAt: null, lastFillAt: null,
    finalizedBlock: null, finalizedTimestamp: null, lagBlocks: null, error: null,
    finality: 'polygon-finalized', historyStartBlock: null,
    history: 'No historical replay before this process starts. Restart starts a new coverage interval; earlier trades are not recovered.',
    gap: { active: true, since: now(), message: 'Connecting; finalized settlement coverage has not started.' },
    outageCount: 0, lastOutageStart: null, lastOutageEnd: null,
  };
  const notify = () => { try { onHealth(); } catch { /* Health listeners must not interrupt ingestion. */ } };
  const getHealth = () => ({
    ...health, gap: { ...health.gap }, activeRpc,
    rpc: endpoints.map(({ id, available, lastSuccessAt, error, retryAt }) => ({ id, available, lastSuccessAt, error, retryAt })),
  });
  const unavailable = (message) => {
    health.status = cursor === null ? 'offline' : 'degraded';
    health.error = message;
    if (!health.gap.active) {
      health.outageCount++;
      health.lastOutageStart = now();
      health.gap = { active: true, since: now(), message };
    } else health.gap.message = message;
    notify();
  };
  const pause = (ms) => new Promise(resolve => {
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    wake = () => { clearTimeout(timer); wake = null; resolve(); };
  });
  async function invoke(endpoint, method, params) {
    let response;
    try {
      response = await fetch(endpoint.url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
      });
    } catch {
      throw new Error(`${method}: network unavailable or request timed out`);
    }
    if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
    let body;
    try { body = await response.json(); } catch { throw new Error(`${method}: invalid RPC response`); }
    // Never relay server error text: it may echo an authenticated endpoint URL.
    if (body.error || body.result === undefined || body.result === null) throw new Error(`${method}: RPC error ${body.error?.code ?? 'missing result'}`);
    return body.result;
  }
  async function rpc(method, params, validate = () => {}) {
    let failure = 'All Polygon RPC endpoints are in retry backoff';
    for (const endpoint of endpoints) {
      if (!running) throw new Error('Monitor stopped');
      if (endpoint.retryAt > now()) continue;
      try {
        if (!endpoint.chainChecked) {
          if (BigInt(await invoke(endpoint, 'eth_chainId', [])) !== 137n) throw new Error('RPC is not Polygon chain 137');
          endpoint.chainChecked = true;
        }
        const result = await invoke(endpoint, method, params);
        validate(result);
        endpoint.available = true;
        endpoint.failures = 0;
        endpoint.retryAt = 0;
        endpoint.lastSuccessAt = now();
        endpoint.error = null;
        activeRpc = endpoint.id;
        return result;
      } catch (error) {
        if (!running) throw error;
        endpoint.available = false;
        endpoint.error = error.message;
        endpoint.failures++;
        endpoint.retryAt = now() + Math.min(60000, 2000 * 2 ** Math.min(endpoint.failures, 5));
        failure = `${endpoint.id}: ${error.message}`;
      }
    }
    throw new Error(failure);
  }
  async function tick() {
    const head = await rpc('eth_getBlockByNumber', ['finalized', false], block => {
      if (!block.hash || !block.number || !block.timestamp) throw new Error('Finalized block unavailable');
      if (now() / 1000 - Number(BigInt(block.timestamp)) > 120) throw new Error('Finalized RPC head is over two minutes stale');
    });
    const headNumber = BigInt(head.number);
    health.finalizedBlock = Number(headNumber);
    health.finalizedTimestamp = Number(BigInt(head.timestamp));
    if (cursor === null) {
      cursor = headNumber - 1n;
      health.historyStartBlock = Number(headNumber);
      health.history = `Coverage begins at finalized block ${headNumber}; older history is not replayed. Restart begins a new interval.`;
    }
    if (headNumber < cursor) throw new Error('RPC finalized head is behind the processed cursor; waiting without skipping blocks');
    if (cursorHash) {
      await rpc('eth_getBlockByNumber', [hex(cursor), false], block => {
        if (block.hash?.toLowerCase() !== cursorHash.toLowerCase()) throw new Error('Finalized checkpoint hash changed; refusing divergent history');
      });
    }
    // Bounded work per pass keeps health, stop, and finality checks responsive.
    for (let batch = 0; running && cursor < headNumber && batch < 4; batch++) {
      const from = cursor + 1n;
      const to = from + BigInt(windowSize - 1) < headNumber ? from + BigInt(windowSize - 1) : headNumber;
      let logs;
      try {
        logs = await rpc('eth_getLogs', [{ address: V2_EXCHANGES, topics: [MATCHED_TOPIC], fromBlock: hex(from), toBlock: hex(to) }], result => {
          if (!Array.isArray(result)) throw new Error('Invalid settlement log response');
          // Known public provider maximum. Treat a full page as potentially truncated.
          if (result.length >= 10000) throw new Error('Settlement log result may be truncated');
        });
      } catch (error) {
        windowSize = Math.max(1, Math.floor(windowSize / 2));
        throw error;
      }
      logs.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
      const blocks = new Map([[head.number, head]]);
      const endBlock = to === headNumber ? head : await rpc('eth_getBlockByNumber', [hex(to), false]);
      blocks.set(hex(to), endBlock);
      for (const log of logs) {
        if (!running) return;
        const logBlock = BigInt(log.blockNumber);
        if (logBlock < from || logBlock > to) throw new Error('RPC returned a log outside the requested block window');
        const id = `${log.transactionHash.toLowerCase()}:${Number(BigInt(log.logIndex))}`;
        if (seen.has(id)) continue;
        // Decode first to avoid timestamp RPC requests for below-floor fills.
        const { args } = decodeEventLog({ abi: [ORDERS_MATCHED], data: log.data, topics: log.topics, strict: true });
        const collateral = args.side === 0 ? args.makerAmountFilled : args.takerAmountFilled;
        if (Number(collateral) / 1e6 < getMinAmount()) continue;
        const key = hex(logBlock);
        if (!blocks.has(key)) blocks.set(key, await rpc('eth_getBlockByNumber', [key, false]));
        const fill = normalizeSettlementLog(log, blocks.get(key));
        if (!running) return;
        await onFill(fill);
        seen.add(id);
        if (seen.size > 10000) seen.delete(seen.values().next().value);
        health.lastFillAt = now();
      }
      if (!running) return;
      cursor = to;
      cursorHash = endBlock.hash;
      health.lastBlock = Number(cursor);
      health.lastMessageAt = now();
      windowSize = Math.min(100, windowSize + 5);
    }
    if (!running) return;
    health.lagBlocks = Number(headNumber - cursor);
    health.lastMessageAt = now();
    if (cursor === headNumber) {
      health.status = 'live';
      health.error = null;
      if (health.gap.active && health.lastOutageStart) health.lastOutageEnd = now();
      health.gap = { active: false, since: null, message: null };
    } else {
      health.status = 'degraded';
      health.gap = { active: true, since: health.gap.since ?? now(), message: `Catching up ${health.lagBlocks} finalized blocks; cursor is preserved.` };
    }
    notify();
  }
  async function loop() {
    let failures = 0;
    while (running) {
      try {
        await tick();
        failures = 0;
      } catch (error) {
        if (!running) break;
        failures++;
        unavailable(`${error.message}. Cursor retained; missing blocks will be replayed on recovery.`);
      }
      if (running) await pause(failures ? Math.min(30000, 1000 * 2 ** Math.min(failures, 5)) : health.lagBlocks > 0 ? 100 : 2000);
    }
  }
  return {
    start() {
      if (running) return startPromise;
      running = true;
      controller = new AbortController();
      health.status = 'connecting';
      notify();
      loopPromise = loop();
      // Starting is non-blocking: outages must not prevent the HTTP server starting.
      startPromise = Promise.resolve();
      return startPromise;
    },
    stop() {
      running = false;
      controller?.abort();
      wake?.();
      health.status = 'offline';
      health.gap = { active: true, since: now(), message: 'Settlement monitor stopped; no new blocks are being ingested.' };
      notify();
      return loopPromise;
    },
    getHealth,
  };
}
