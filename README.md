# 🐋 Polymarket Whale Watch

Shows **large Polymarket trades in real time** — the idea being to spot smart money and bet *with*
the whale, on the theory they know something.

Trades are detected two ways, and the dashboard merges them:

- **Polymarket's market WebSocket** — the fast path. A fill shows up within a second of printing,
  but the public feed carries no wallet address, so the row starts as *Settlement pending*.
- **Polygon settlement logs** — the authoritative path. A small Bun process reads `OrdersMatched`
  events from the ctf-exchange contracts at **finalized** blocks, which is where the taker's wallet
  actually comes from. When a settlement log matches a streamed fill, the row is updated in place
  with the trader and marked *confirmed* — typically 5–10 seconds after it first appears.

A confirmed trade in the feed has been read off-chain, not inferred.

## Run it

Needs [Bun](https://bun.sh) ≥ 1.3. No API key, no account.

```bash
bun install
bun run start        # then open http://localhost:8777
```

Opening `index.html` directly from disk will *not* work — the page says so rather than showing a
dead feed. It needs the backend for trade detection and wallet attribution.

Environment variables (all optional):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8777` | HTTP port. |
| `MIN_AMOUNT` | `10000` | Starting detection floor in USD. The dashboard overrides this via `/api/config`. |
| `MIN_VOLUME` | `10000` | Discovery scope: only markets with at least this much lifetime volume are subscribed. See *Coverage* below. |
| `POLYGON_RPC_URL` | — | Preferred Polygon RPC. Tried before the bundled public endpoints. |

## What it shows

- **Live feed** of trades whose USD notional (`size × price`) clears your threshold, newest on top,
  pushed over SSE as they happen. Each row shows its origin (*Market stream* / *Settlement log*) and
  its settlement state, so a pending row is never dressed up as a confirmed one.
- Per trade: **BUY/SELL**, market + outcome, **entry price / implied odds**, USD size, the trader
  (links to their Polymarket profile), and a **Trade ↗** button straight to the market.
- **(avg $X, low $Y, high $Z)** next to each trader — historical bet-size stats from that wallet's
  recent trades (Data API v2 `?user=`, cached per wallet and re-read when the wallet trades again
  after 10 minutes). Only wallets with a row that passes the other filters are looked up. A trade near a trader's
  *high* — or far above their *average* — is a conviction outlier; hover to see the sample size.
- **🎯 LONGSHOT** flags big buys at long odds (≤20¢). **🔒 FAVORITE** flags buys near certainty
  (≥90¢). Trades ≥ $250k get a gold glow.
- **Top wallets** leaderboard: who's moving the most size in the retained buffer, with net buy/sell.
  Only attributed wallets appear; pending rows stay visible in the feed.
- **Current executable quote** on demand — click a row's quote button to pull live top-of-book from
  the server's subscription. It is labelled stale whenever the book is old or the socket is not live.

## History

The feed is not limited to what arrives while the page is open. On load it pages Polymarket's public
trade feed backwards, at your minimum, to the start of the selected **Period** (24 hours, 7 days or
30 days; 30 by default), and a line above the feed shows how far it has reached. This works with the
backend and on Vercel.

- Trades are grouped under a header per calendar day with that day's count, notional and buy/sell
  split. Within the last hour a row reads "5m ago"; older rows show their clock time.
- The header totals (**Trades**, **Notional**, **Net flow**) and **Top wallets** cover the whole period
  under the current filters, not only the rows drawn. **Show more** draws the next 150.
- 30 days at $100k is one request (about 700 trades); at $10k it is about 25 requests and 25,000
  trades. The page holds at most 50,000, and says so if a low minimum hits that before the period ends.
- Raising the minimum reuses what is loaded; lowering it loads the difference.
- Polymarket's feed covers the current and previous month, so 30 days is always available and nothing
  older than that is.
- Trader history is read lazily, newest first, only as far back as the rows on screen need.

## Controls

- **Minimum trade size** — presets ($10k–$500k) plus a custom field. This is sent to the server and
  becomes the *detection* floor. Lowering it captures future trades, not missed history.
- **Period** — 24 hours / 7 days / 30 days. See *History* above.
- **Maximum (optional)** — cap the upper end to see a size band (e.g. only $40k–$100k).
- **Implied odds** — Any / Under 50% / Over 50%. A trade's price *is* its implied probability, so
  **Under 50% + Buys** surfaces contrarian/longshot bets.
- **Side** — All / Buys / Sells. (`SELL @ 100¢` is usually someone cashing out a resolved position,
  not a fresh directional bet.)
- **Market** — Active / Closed. Status is looked up per market on the Gamma API and re-checked
  every 10 minutes; unverified markets are never claimed to be active.
- **Trader → Near their high** — keeps only trades at (or within 25% below) the trader's recent high
  bet size. Needs the wallet's stats to load, so rows fill in as those resolve.
- **Trader → Win rate >75%** — keeps only wallets that turned a profit in more than 75% of their
  settled markets, over at least 5 of them. See *Win rate* below.
- **LIVE pill** — pause/resume. Pausing closes the connection; resuming does not replay what was
  missed while closed.
- **Theme** — Light / Dark, persisted across visits.

**Status** in the header toggles the health panel: socket count, subscribed assets, discovery state,
settlement block and lag, the active detection floor, and any open or past gap. It is collapsed by
default so the feed stays readable; row provenance (source, settlement state, block, share count) is
on hover over each row's `confirmed` marker.

## Win rate

Each wallet line shows `avg` and `high` recent trade size, then its win rate and realised P&L, e.g.
`59% win -$1.39M`. Hover for the full basis.

Win rate is the share of the wallet's **settled** markets that made money, computed from one ledger
over one window: its recent public activity. Buys are cost, sells and redemptions are proceeds, and a
market counts only once the wallet holds no open position in it. Markets with no cost basis inside
the window are skipped. A rate needs at least 5 settled markets, otherwise it is not shown.

The two obvious sources are each wrong alone, which is why it is computed this way:

- `/positions` keeps only *losing* settled rows — winners are redeemed and disappear — so it scores
  roughly 0% for everybody.
- Redemptions are all-time while `/positions` is a current snapshot, so that ratio scores roughly
  90% for everybody, including wallets deep in the red.

**Read win rate with the P&L, not instead of it.** Buying favourites at 90¢ wins most of the time and
earns little; buying longshots loses most of the time and can still be very profitable. In sampling,
the median wallet sat near 43% and none exceeded 75%, so the >75% filter is a deliberately narrow
screen and will often show nothing. The feed says `0 of N detected match these filters` when that
happens, rather than going silently blank.

## Trader lookup

Type a username, a `0x…` wallet or a polymarket.com profile URL into **Search** in the header. This opens `/trader?q=…`, which shows the trader's true stats. You can also call `GET /api/trader?q=…` for the raw JSON.

Profiles look like near-100% win rates because losing shares are never redeemed. They sit in open positions at $0 instead of moving to the closed tab. The lookup counts them:

- **Wins:** closed positions with realized PnL > 0, plus redeemable positions priced at 99¢ or more.
- **Losses:** closed positions with realized PnL < 0, plus redeemable positions priced at 1¢ or less (the hidden losers).
- The **true** win rate is shown next to the **naive** one (closed tab only).
- Also shown: realized, unredeemed and unrealized PnL; portfolio value; profit factor; biggest win and loss; average entry on wins (warns at ≥ 90¢); sample size (warns below 20); first and last trade; markets traded; the worst 25 hidden losers.
- **JSON** and **CSV** buttons download the report.

Implementation notes (`lib/trader-stats.js`):

- Positions come from `/v2/positions` with cursor paging, 1000 per page (the API maximum). That API ignores `status=OPEN` and returns redeemable rows too, so open and redeemable positions are fetched together and classified locally.
- On a redeemable row, `realized_pnl` holds only the entry fees. The loss is `total_pnl`.
- Positions are deduped by `conditionId + outcome`. Shares acquired at zero cost (airdrops, transfers) are ignored.
- Requests time out after 15s and retry on 429 and 5xx with backoff. A 410 (retired route) fails at once with a message saying so.
- `public-search` returns at most five fuzzy matches and can miss an exact username. When it does, the wallet is read from the polymarket.com profile page (best effort). If neither finds one user, the page lists the matches to pick from.
- Closed positions past the first page are split into last-activity time windows and read 12 at a time, since a cursor can only be walked in order. A 10k-position account reads in about 3 seconds.
- The read stops after 40 seconds on Vercel, which kills a function at 60, and 45 locally. An account too large for that returns `partial: true` and a warning, with figures covering the positions read, weighted to the most recent.
- Reports are cached for 1 minute.

## Deploying to Vercel

Vercel cannot run `server.js`: it is a long-running process holding market WebSockets and an SSE stream. A Vercel deploy serves the static pages instead:

- **Feed:** when `/api/events` does not answer on first load, the page switches to hosted mode. It polls `data-api.polymarket.com/v2/trades` from the browser every 2s, and the status button reads **POLLING**. The first read loads 500 trades; later polls read only the newest 50 and page back if they do not meet the buffer. Each poll URL carries a cache-buster, because Polymarket's CDN caches that feed for up to five minutes per URL. **Book** reads top of book from the CLOB. Settlement confirmation, the server-side detection floor and the copy trader need `bun run start`.
- **Trader lookup:** `api/trader.js` is a Vercel function that wraps `lib/trader-stats.js`. Responses are edge-cached for 1 minute.

`vercel.json` disables the build and install steps, since the function has no dependencies. `.vercelignore` keeps the Bun backend out of the deploy. Hosted mode is as close to live as the public API allows: a trade reaches `/v2/trades` 2–5 seconds after its block, and polling adds about one more. Polymarket's public WebSocket has no all-market trade feed carrying wallets, so only the backend's per-asset subscription is faster. Combo (multi-leg) trades have no single Gamma market; they are labelled **Combo** and never looked up. For the full live feed in the cloud, host `server.js` on a platform that runs persistent processes (Railway, Fly.io, Render).

## Coverage — what this does and does not see

- Subscriptions go out in paced batches (`SUBSCRIBE_CHUNK` assets every `SUBSCRIBE_INTERVAL_MS`).
  Sending a whole shard's assets in one message asks the server for thousands of book dumps at once,
  which overflows its outbound buffer and gets the connection closed with `1013 slow consumer`. A
  reconnect then resends the same burst, so the feed collapses and never recovers. Pacing is what
  keeps it at `live` rather than cycling.
- Polymarket keeps a very large tail of open-but-untraded auto-generated markets (~172k conditions /
  ~345k tokens). Subscribing to all of them makes the public socket drop the connection as a slow
  consumer, so **nothing** arrives. `MIN_VOLUME` (default $10k lifetime volume) keeps the
  subscription set to ~5.5k markets / ~11k tokens, which is where trades of whale size actually
  happen. The floor in force is reported in the health panel. Set `MIN_VOLUME=0` to attempt full
  coverage — expect the socket to be dropped.
- **Neither source replays history.** Coverage begins when the process starts; restarting begins a
  new interval. The settlement monitor keeps its block cursor across outages and replays the blocks
  it missed, but it never reaches back before startup.
- The status pill reports **current** health, so a source that dropped and reconnected reads LIVE
  again. Because the stream cannot replay, the interruption itself is permanent, so the health panel
  keeps a running **Session gaps** count for the life of the process. Live status and gap history
  are separate facts and are reported separately.
- Settlement reads **finalized** blocks only, so attribution trails detection by Polygon's finality
  (~a few seconds to minutes). Confirmed rows are not subject to reorg.
- A settlement fill with no matching stream leg is published on its own rather than dropped, and its
  market metadata is filled in from Gamma once resolved.

## Copy-trade bot

An optional engine that mirrors qualifying whale buys into your own Polymarket
account. It is **off unless armed**, and arming has two separate switches:

```bash
COPY_ENABLED=1 bun run start                 # paper: full decision path, no orders
COPY_ENABLED=1 COPY_LIVE=1 bun run start     # live: sends real orders
```

Paper mode runs the identical logic and logs every order it *would* have placed,
which is how you measure edge before paying for it. `GET /api/bot` returns state,
open positions and the decision log; `POST /api/bot {"action":"halt"}` is the kill
switch.

### Auth: session keys, never your wallet key

Run once, with your deposit wallet key in the environment:

```bash
POLYMARKET_PRIVATE_KEY=0x... POLYMARKET_DEPOSIT_WALLET=0x... bun scripts/authorize-session-key.js
```

It mints a session key, authorizes it for CLOB only, prints it once, and stores
nothing. The bot then runs on that key alone. **A session key can place orders but
cannot withdraw funds**, and is revocable from your Polymarket settings. Your
wallet key is never read by the running bot and should not be put in its
environment. Session keys expire after 180 days.

### Entry

Entry fires only on **attributed** trades. The market websocket carries no wallet
address, so a trade is anonymous for the 5-10s until Polygon settlement names the
taker. Copying sooner would mean copying every whale indiscriminately, including
the losing ones, so the engine pays the latency on purpose. A wallet must clear
`COPY_MIN_SETTLED` settled markets, `COPY_MIN_ROI` return on stake, and
`COPY_MIN_WIN_RATE` before any order is considered.

### Sizing: Kelly on ROI, not win rate

For a binary outcome bought at price `c`, Kelly is `f* = (p - c) / (1 - c)`.

The input that matters is `p`. **Win rate is the wrong input**: a wallet buying 90c
favourites wins ~85% of the time with no edge at all, and feeding that in as `p`
would systematically over-bet favourites. Realised return on stake is already
edge-relative-to-price, so the engine uses it: a wallet returning `roi` at market
price `c` implies `p = c · (1 + roi)`, which recovers exactly `roi` in expectation.

`roi` is shrunk toward zero by sample size (`roi · n/(n+20)`) so a wallet with five
settled markets cannot claim a large edge. The final size is the **minimum** of
fractional Kelly, a bankroll fraction, a flat per-trade cap, and a fraction of the
whale's own notional — the most conservative cap always wins, and the binding one
is reported in the log.

### Exits

- **Fixed stop** at `COPY_STOP_LOSS_PCT` below entry, plus optional take-profit.
- **Whale exit mirror**: when the wallet you copied sells that asset, you sell too.
- **Max hold** backstop.

Polymarket has **no native stop-loss or conditional order type**, so the stop is a
polling loop that submits a FAK sell. It is best effort: binary markets gap (60c to
2c on news, with nothing in between) and thin books may not fill the exit at all.
It reduces risk; it does not cap it.

### Risk limits

Every gate fails closed, and all are enforced before an order is sent:

| Variable | Default | Meaning |
| --- | --- | --- |
| `COPY_MAX_TRADE_USD` | `25` | Hard cap per position. |
| `COPY_MAX_EXPOSURE_USD` | `250` | Total open exposure. |
| `COPY_MAX_DAILY_LOSS_USD` | `100` | Realised daily loss that halts trading until tomorrow. |
| `COPY_MAX_POSITIONS` | `10` | Concurrent positions. |
| `COPY_MAX_PER_MARKET_USD` | `50` | Exposure to any one market. |
| `COPY_MAX_ORDERS_PER_HOUR` | `30` | Rate limit. |
| `COPY_KELLY_FRACTION` | `0.25` | Fraction of full Kelly. |
| `COPY_SLIPPAGE_PCT` | `0.02` | `maxPrice` headroom over the fill estimate. |

A 60s per-market cooldown stops one whale's several fills becoming several copies.

### Requires a working Polygon RPC

The bot depends entirely on settlement attribution, which needs Polygon RPC access.
The bundled public endpoints are blocked on some networks (corporate wifi and VPNs
commonly block them). If the health panel shows `Settlement: offline` with
`All Polygon RPC endpoints are in retry backoff`, set your own:

```bash
POLYGON_RPC_URL=https://polygon-mainnet.g.alchemy.com/v2/<key> bun run start
```

Without it, no trade is ever attributed, and the bot correctly places nothing.

## Notes & caveats

- USD value = `size × price`. Size is share count; price is the 0–1 probability (also the cost per
  share and the implied odds).
- `OrdersMatched` is the taker's aggregate. Individual maker legs are deliberately not counted as
  separate trades.
- The public stream has no replay cursor and no per-asset subscription acknowledgement, so full
  delivery cannot be guaranteed. Gaps are surfaced rather than papered over.
- **Not financial advice.** "Following the whale" assumes they know something. Sometimes they're
  just hedging, market-making, or wrong.
