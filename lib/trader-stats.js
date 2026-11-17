const GAMMA = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const PAGE = 1000; // The API maximum: paging is sequential, so page size is the speed.
const MAX_PAGES = 400; // A runaway-cursor guard; the time budget is the real limit.
// Closed positions are the bulk of a large account and a cursor can only be
// walked in order, so past one page they are split into last-activity time
// windows and the windows are walked concurrently. Measured on a 10.7k-position
// account: 7.1s in one walk, 1.5s in 16 windows, identical rows.
const WINDOW_ROWS = 600;        // target rows per window
const MAX_WINDOWS = 64;
const WINDOW_CONCURRENCY = 12;  // /v2/positions allows 200 requests per 10s per IP
// A Vercel function is killed at 60s. Stop reading before that and report on
// what was read, rather than returning nothing.
export const DEFAULT_BUDGET_MS = 45_000;
const WIN_PRICE = 0.99;
const LOSS_PRICE = 0.01;
const FAVOURITE_ENTRY = 0.9;
const MIN_SAMPLE = 20;

export class LookupError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

const num = value => {
  const n = typeof value === "number" ? value : Number.parseFloat(value);
  return Number.isFinite(n) ? n : 0;
};
const str = value => (value == null ? "" : String(value));

// Retries 429 and 5xx with backoff, honouring Retry-After when present.
async function getJson(url, { signal, retries = 4, allow404 = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
    } catch (error) {
      if (signal?.aborted || attempt >= retries) throw new LookupError(`${url.host}${url.pathname} unreachable: ${error.message}`, 502);
      await sleep(backoff(attempt));
      continue;
    }
    if (res.ok) return res.json();
    if (res.status === 404 && allow404) return null;
    if (res.status === 410) throw new LookupError(`Polymarket has retired ${url.pathname}; this app needs updating to the current API.`, 502);
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
      continue;
    }
    throw new LookupError(`${url.host}${url.pathname} returned HTTP ${res.status}`, 502);
  }
}
const backoff = attempt => 500 * 2 ** attempt + Math.random() * 250;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Accepts a 0x wallet, a polymarket.com profile URL (/profile/0x… or /@name), or a username.
export function parseQuery(raw) {
  let q = str(raw).trim();
  if (!q) throw new LookupError("Enter a username, wallet address or profile URL.");
  if (/polymarket\.com/i.test(q)) {
    try {
      const path = new URL(q.startsWith("http") ? q : `https://${q}`).pathname;
      const wallet = path.match(/0x[0-9a-fA-F]{40}/);
      if (wallet) return { wallet: wallet[0].toLowerCase() };
      const handle = path.match(/\/@([^/?#]+)/) || path.match(/\/profile\/([^/?#]+)/);
      if (handle) q = decodeURIComponent(handle[1]);
    } catch {
      throw new LookupError("That profile URL could not be parsed.");
    }
  }
  q = q.replace(/^@/, "");
  if (/^0x[0-9a-fA-F]{40}$/.test(q)) return { wallet: q.toLowerCase() };
  if (/^0x[0-9a-fA-F]*$/.test(q)) throw new LookupError("Wallet addresses are 0x followed by 40 hex characters.");
  return { username: q };
}

export async function searchProfiles(username, { signal } = {}) {
  const url = new URL("/public-search", GAMMA);
  url.searchParams.set("q", username);
  url.searchParams.set("search_profiles", "true");
  url.searchParams.set("limit_per_type", "10");
  const body = await getJson(url, { signal });
  const seen = new Set();
  const profiles = [];
  for (const p of Array.isArray(body?.profiles) ? body.profiles : []) {
    const wallet = str(p.proxyWallet).toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(wallet) || seen.has(wallet)) continue;
    seen.add(wallet);
    profiles.push({ wallet, name: str(p.name), pseudonym: str(p.pseudonym), image: str(p.profileImage) });
  }
  return profiles;
}

// public-search returns at most five fuzzy matches and can omit the exact
// username, so read the wallet from the profile page's embedded query cache.
// Best effort: this depends on polymarket.com markup, not a documented API.
async function walletFromProfilePage(username, signal) {
  try {
    const res = await fetch(`https://polymarket.com/@${encodeURIComponent(username)}`, {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "text/html" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const match = (await res.text()).match(/user-stats\\?",\\?"(0x[0-9a-fA-F]{40})/);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

// Resolves a query to one wallet, or throws with the candidates when it is ambiguous.
export async function resolveWallet(raw, { signal } = {}) {
  const parsed = parseQuery(raw);
  if (parsed.wallet) return parsed.wallet;
  const matches = await searchProfiles(parsed.username, { signal });
  const exact = matches.filter(m => m.name.toLowerCase() === parsed.username.toLowerCase());
  if (exact.length === 1) return exact[0].wallet;
  if (!exact.length) {
    const wallet = await walletFromProfilePage(parsed.username, signal);
    if (wallet) return wallet;
  }
  if (!matches.length) throw new LookupError(`No Polymarket user found for "${parsed.username}".`, 404);
  throw new LookupError(`Several users match "${parsed.username}". Pick one.`, 300, { candidates: matches });
}

// Walks one cursor chain. Stops early, flagging ctx.partial, once the budget is
// spent; rows are normalized as they arrive so a large account is not held raw.
async function walkPositions(wallet, params, ctx, first = null) {
  const rows = [];
  let body = first;
  let cursor = first?.pagination?.next_cursor || null;
  if (first) {
    rows.push(...first.data.map(normalize));
    if (!first.pagination?.has_more || !cursor) return rows;
  }
  for (let page = 0; page < MAX_PAGES; page++) {
    if (Date.now() > ctx.deadline) { ctx.partial = true; return rows; }
    const url = new URL("/v2/positions", DATA_API);
    url.searchParams.set("user", wallet);
    url.searchParams.set("limit", String(PAGE));
    for (const [key, value] of Object.entries(params)) if (value != null) url.searchParams.set(key, String(value));
    if (cursor) url.searchParams.set("cursor", cursor);
    body = await getJson(url, { signal: ctx.signal });
    if (!Array.isArray(body?.data)) throw new LookupError("/v2/positions returned an unexpected shape", 502);
    rows.push(...body.data.map(normalize));
    cursor = body.pagination?.next_cursor;
    if (!body.pagination?.has_more || !cursor) return rows;
  }
  ctx.partial = true;
  return rows;
}

// Splits [from, now] into contiguous windows, newest first. The oldest has no
// lower bound and the newest no upper bound, so nothing falls outside them.
export function timeWindows(from, now, count) {
  const step = Math.max(1, Math.ceil((now - from) / count));
  const windows = [];
  for (let i = 0; i < count; i++) {
    windows.push({
      start: i === 0 ? null : from + i * step + 1,
      end: i === count - 1 ? null : from + (i + 1) * step,
    });
  }
  return windows.reverse();
}

async function fetchClosed(wallet, statsPromise, ctx) {
  const url = new URL("/v2/positions", DATA_API);
  url.searchParams.set("user", wallet);
  url.searchParams.set("limit", String(PAGE));
  url.searchParams.set("status", "CLOSED");
  const first = await getJson(url, { signal: ctx.signal });
  if (!Array.isArray(first?.data)) throw new LookupError("/v2/positions returned an unexpected shape", 502);
  // One page is the whole answer for most accounts: no extra round trip.
  if (!first.pagination?.has_more) return first.data.map(normalize);

  const stats = await statsPromise;
  const joined = num(stats?.data?.join_date);
  const markets = num(stats?.data?.trades);
  // Without a join date there is no range to split; continue the cursor instead.
  if (!joined || !markets) return walkPositions(wallet, { status: "CLOSED" }, ctx, first);

  const now = Math.floor(Date.now() / 1000);
  const count = Math.min(MAX_WINDOWS, Math.max(2, Math.ceil(markets / WINDOW_ROWS)));
  const windows = timeWindows(joined, now, count);
  // The first page's rows are re-read inside their windows; dedupe drops them.
  const rows = first.data.map(normalize);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(WINDOW_CONCURRENCY, windows.length) }, async () => {
    // Newest windows go first, so a read cut short by the budget keeps the most recent history.
    while (next < windows.length) {
      if (Date.now() > ctx.deadline) { ctx.partial = true; return; }
      const window = windows[next++];
      rows.push(...await walkPositions(wallet, { status: "CLOSED", start: window.start, end: window.end }, ctx));
    }
  }));
  return rows;
}

async function fetchTradeEdge(wallet, direction, signal) {
  const url = new URL("/v2/activity", DATA_API);
  url.searchParams.set("user", wallet);
  url.searchParams.set("type", "TRADE");
  url.searchParams.set("limit", "1");
  url.searchParams.set("sort_direction", direction);
  // The default window starts three years back; 1 asks for full history.
  url.searchParams.set("start", "1");
  const body = await getJson(url, { signal });
  const ts = Array.isArray(body?.data) && body.data[0] ? num(body.data[0].timestamp) : 0;
  return ts > 0 ? new Date(ts * 1000).toISOString() : null;
}

function normalize(p) {
  return {
    conditionId: str(p.condition_id),
    outcome: str(p.outcome),
    title: str(p.title),
    slug: str(p.slug),
    eventSlug: str(p.event_slug),
    icon: str(p.icon),
    status: str(p.status).toUpperCase(),
    redeemable: p.redeemable === true,
    size: num(p.current_size),
    avgPrice: num(p.avg_price),
    curPrice: num(p.current_price),
    // Closed rows zero their cost fields, so rebuild cost from size × entry.
    cost: num(p.total_cost_usdc) || num(p.entry_cost_usdc) || num(p.total_size) * num(p.avg_price),
    value: num(p.current_value),
    realizedPnl: num(p.realized_pnl),
    unrealizedPnl: num(p.unrealized_pnl),
    totalPnl: num(p.total_pnl),
    endDate: str(p.end_date),
    firstEntry: num(p.first_entry_at),
    lastEvent: num(p.last_event_at),
  };
}

function dedupe(rows) {
  const out = new Map();
  for (const row of rows) {
    if (!row.conditionId) continue;
    const key = `${row.conditionId}:${row.outcome}`;
    if (!out.has(key)) out.set(key, row);
  }
  return [...out.values()];
}

// Pure: turns positions into stats. On a redeemable row realized_pnl holds only
// fees, so the resolved P&L of an unredeemed share is total_pnl.
export function computeStats({ closed, current }) {
  closed = dedupe(closed);
  current = dedupe(current);
  const redeemable = current.filter(p => p.redeemable || p.status === "REDEEMABLE");
  const open = current.filter(p => !(p.redeemable || p.status === "REDEEMABLE"));

  const resolved = [];
  for (const p of closed) {
    if (p.realizedPnl > 0) resolved.push({ ...p, result: "win", pnl: p.realizedPnl, source: "closed" });
    else if (p.realizedPnl < 0) resolved.push({ ...p, result: "loss", pnl: p.realizedPnl, source: "closed" });
  }
  const pending = [];
  for (const p of redeemable) {
    // Shares the wallet never paid for (airdrops, transfers) are not bets.
    if (p.cost <= 0) continue;
    if (p.curPrice >= WIN_PRICE) resolved.push({ ...p, result: "win", pnl: p.totalPnl, source: "redeemable" });
    else if (p.curPrice <= LOSS_PRICE) resolved.push({ ...p, result: "loss", pnl: p.totalPnl, source: "redeemable" });
    else pending.push(p);
  }

  const wins = resolved.filter(r => r.result === "win");
  const losses = resolved.filter(r => r.result === "loss");
  const naiveWins = closed.filter(p => p.realizedPnl > 0).length;
  const naiveLosses = closed.filter(p => p.realizedPnl < 0).length;
  const grossWin = wins.reduce((s, r) => s + r.pnl, 0);
  const grossLoss = -losses.reduce((s, r) => s + r.pnl, 0);
  const hiddenLosers = losses.filter(r => r.source === "redeemable").sort((a, b) => a.pnl - b.pnl);
  const avgEntryWins = wins.length ? wins.reduce((s, r) => s + r.avgPrice, 0) / wins.length : null;
  const byPnl = [...resolved].sort((a, b) => b.pnl - a.pnl);
  const sample = wins.length + losses.length;

  const warnings = [];
  if (sample < MIN_SAMPLE) warnings.push(`Only ${sample} resolved positions. Win rate is not meaningful below ${MIN_SAMPLE}.`);
  if (avgEntryWins != null && avgEntryWins >= FAVOURITE_ENTRY)
    warnings.push(`Average entry on wins is ${(avgEntryWins * 100).toFixed(1)}¢. This trader mostly buys near-certain outcomes, so a high win rate earns little per trade.`);
  if (hiddenLosers.length)
    warnings.push(`${hiddenLosers.length} losing positions were never redeemed and do not appear in the closed tab.`);

  const pick = r => r && {
    title: r.title, outcome: r.outcome, slug: r.slug, eventSlug: r.eventSlug, icon: r.icon,
    avgPrice: r.avgPrice, cost: r.cost, pnl: r.pnl, source: r.source,
  };

  const all = [...closed, ...current];
  const firsts = all.map(p => p.firstEntry).filter(t => t > 0);
  const lasts = all.map(p => p.lastEvent || p.firstEntry).filter(t => t > 0);
  const iso = ts => new Date(ts * 1000).toISOString();

  return {
    positionFirstTrade: firsts.length ? iso(Math.min(...firsts)) : null,
    positionLastTrade: lasts.length ? iso(Math.max(...lasts)) : null,
    positionMarkets: new Set(all.map(p => p.conditionId)).size,
    trueWinRate: sample ? wins.length / sample : null,
    naiveWinRate: naiveWins + naiveLosses ? naiveWins / (naiveWins + naiveLosses) : null,
    wins: wins.length,
    losses: losses.length,
    hiddenWins: wins.filter(r => r.source === "redeemable").length,
    hiddenLosses: hiddenLosers.length,
    naiveWins,
    naiveLosses,
    sample,
    realizedPnl: closed.reduce((s, p) => s + p.realizedPnl, 0),
    unredeemedPnl: redeemable.reduce((s, p) => s + p.totalPnl, 0),
    unrealizedPnl: open.reduce((s, p) => s + p.unrealizedPnl, 0),
    openValue: open.reduce((s, p) => s + p.value, 0),
    grossWin,
    grossLoss,
    // No losses means an unbounded ratio; the page renders that from grossLoss === 0.
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    avgEntryWins,
    biggestWin: wins.length ? pick(byPnl[0]) : null,
    biggestLoss: losses.length ? pick(byPnl[byPnl.length - 1]) : null,
    hiddenLosers: hiddenLosers.slice(0, 25).map(pick),
    counts: { closed: closed.length, redeemable: redeemable.length, open: open.length, pending: pending.length },
    warnings,
  };
}

export async function traderReport(raw, { signal, budgetMs = DEFAULT_BUDGET_MS } = {}) {
  const ctx = { signal, deadline: Date.now() + budgetMs, partial: false };
  const wallet = await resolveWallet(raw, { signal });
  const profileUrl = new URL("/public-profile", GAMMA);
  profileUrl.searchParams.set("address", wallet);
  const valueUrl = new URL("/v2/value", DATA_API);
  valueUrl.searchParams.set("user", wallet);
  // user-stats replaces /traded: data.trades is the distinct-market count.
  const tradedUrl = new URL("/v2/user-stats", DATA_API);
  tradedUrl.searchParams.set("user", wallet);
  const tradedPromise = getJson(tradedUrl, { signal });

  // The default status returns open and redeemable rows together, so fetch
  // everything still held in one pass and classify it locally.
  const [profile, closedRows, currentRows, value, traded, firstTrade, lastTrade] = await Promise.all([
    getJson(profileUrl, { signal, allow404: true }),
    fetchClosed(wallet, tradedPromise, ctx),
    walkPositions(wallet, {}, ctx),
    getJson(valueUrl, { signal }),
    tradedPromise,
    fetchTradeEdge(wallet, "ASC", signal),
    fetchTradeEdge(wallet, "DESC", signal),
  ]);

  const closed = closedRows.filter(p => p.status === "CLOSED" || !p.status);
  const current = currentRows.filter(p => p.status !== "CLOSED");
  if (!closed.length && !current.length && !firstTrade) {
    throw new LookupError(profile ? "This user has no trades yet." : `No Polymarket account found for ${wallet}.`, 404);
  }

  const stats = computeStats({ closed, current });
  const { positionFirstTrade, positionLastTrade, positionMarkets, ...rest } = stats;
  // /activity and /user-stats do not reach back to the oldest accounts, so fall back
  // to the timestamps carried on the positions themselves.
  const earliest = [firstTrade, positionFirstTrade].filter(Boolean).sort()[0] || null;
  const latest = [lastTrade, positionLastTrade].filter(Boolean).sort().at(-1) || null;

  if (ctx.partial) {
    rest.warnings = [
      `This account is too large to read in full within ${Math.round(budgetMs / 1000)}s. These figures cover the ${(closed.length + current.length).toLocaleString("en-US")} positions read, weighted to the most recent, not the whole history.`,
      ...rest.warnings,
    ];
  }

  return {
    wallet,
    partial: ctx.partial,
    profile: {
      name: str(profile?.name),
      pseudonym: str(profile?.pseudonym),
      image: str(profile?.profileImage),
      createdAt: str(profile?.createdAt),
      verified: profile?.verifiedBadge === true,
    },
    portfolioValue: num(value?.data?.value),
    marketsTraded: Math.max(num(traded?.data?.trades), positionMarkets),
    firstTrade: earliest,
    lastTrade: latest,
    ...rest,
  };
}
