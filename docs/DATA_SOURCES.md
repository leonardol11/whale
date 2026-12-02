# Data sources

Verified 2026-11-30. Labels: **DOC** = official Polymarket docs, **PROBED** = a live call was made this session, **UNVERIFIED** = third-party or not tested. Re-check before relying on anything here after a Polymarket changelog entry.

Doc entry points: `https://docs.polymarket.com/llms.txt`, `https://data-api.polymarket.com/v2/openapi.json`, `https://docs.polymarket.com/changelog/predictions.md`, `https://docs.polymarket.com/api-reference/rate-limits.md`.

## What to know first

1. **Data API v1 is retired** (2026-11-02); every v1 route returns HTTP 410. The repo is already on v2. (DOC + PROBED)
2. **v2 is cursor-only.** `offset` returns 400; `limit` max is 1000. There is no depth cap: 12,000 rows were walked at about 1.7s per page. Cursors are keyset on `(block_timestamp, sequence_id)`. The same filters must be re-sent on every page. (DOC + PROBED)
   - The cursor is base64 JSON `{data:{type, params:{l, ts, sq, d, dir, u}}, sig}`: limit, last timestamp, last sequence id, offset, direction and user, signed. It has **no visible expiry** and does **not** carry `type` or other filters: a cursor minted under one `type` set was accepted with a different one, so changing filters mid-walk silently changes the result. A tampered cursor returns `400 {"error":"invalid cursor","code":"invalid_request","retryable":false}`. (PROBED 2026-11-30, Phase 2a)
   - `start` and `end` are both **inclusive** (`start=end=T` returned all 8 rows at T). (PROBED, matches openapi)
   - `sequence_id` is not exposed on rows, so rows sharing a timestamp can only be ordered by API order; it was stable across repeated walks of the test wallet. (PROBED)
3. **Pass `start=1` for full history.** Without it `/v2/activity` and `/v2/trades?user=` silently start three years back. (PROBED)
4. **Do not use `/v2/trades` defaults.** `taker_only` defaults to true, so maker fills vanish; one probe wallet returned 0 rows by default and 212 with `taker_only=false`. `/v2/activity?type=TRADE` returned the same 212. Use `/v2/activity`. (PROBED)
5. **Activity rows have no unique id, no fee and no log index.** Byte-identical rows occur (10 in 12,000 for one wallet; 3 in one transaction for the test wallet). Keep multiplicity; never dedup on a composite key. (PROBED)
6. **Token transfers are not in the API** (`type=TRANSFER` returns 400). They show only as unexplained balances. Chain logs are the only explicit source. (PROBED)
7. **Deposits, withdrawals and tips are available but hidden by default**: `exclude_deposits_withdrawals=false` adds `DEPOSIT`/`WITHDRAWAL`; `TIP` (user-to-user pUSD transfer) appears only when named in `type`. Omitting `type` returns every type except `TIP` (openapi wording). PROBED on the test wallet: `type` omitted plus a separate `type=TIP` walk returned exactly the same multiset of rows as naming all 18 types (10,401 rows, difference 0). Phase 2a uses the two-walk form because an explicit list would hide any type added later. Test wallet: 5 `DEPOSIT`, 16 `WITHDRAWAL`, 15 `TIP` (10 `IN`, 5 `OUT`, up to $60,000 each); none of these were in the 10,365-row discovery count. TIP rows: `side` is `IN`/`OUT`, `size` = `usdc_size` = amount, `condition_id` empty, `outcome_index` 999. (DOC + PROBED)
8. **Multi-wallet accounts are merged.** If `user` is the active wallet of an account owning others, activity, trades and closed positions merge them; each row's `proxy_wallet` says which. Key the ledger on `proxy_wallet`, not on the query. (DOC)
9. **Polymarket's Goldsky subgraphs are dead** (`ENDPOINT_DEPRECATED`, data stale). Goldsky's replacement is paid. (PROBED)
10. **Two migrations in 2026.** 2026-04-28 "CLOB V2": new exchange contracts, pUSD replaced USDC.e. From 2026-11-23 "Protocol V2": new position ledger and exchange for some markets, new id formats, new activity types. The Data API v2 covers all generations; an on-chain indexer would have to cover three exchange generations and two ledgers. (DOC)

## Data API v2 (`https://data-api.polymarket.com/v2`)

No auth. Rate limits per IP (DOC): all routes 800 / 10s; `/trades` 300; `/positions` 200; `/activity` 200; `/prices-history` 200. Excess is throttled by Cloudflare; a 429 with `Retry-After` and a 503 `request_timeout` are also documented. No rate-limit headers are returned (PROBED). Serving lag about 2s (`/v2/status`, PROBED). Responses are `{data, pagination:{limit, has_more, next_cursor}}`.

| Endpoint | Use | Notes |
|---|---|---|
| `/v2/activity?user=` | **Primary ledger source** | `type` CSV, `start`/`end` (epoch seconds), `sort_direction`, `condition` (max 20), `exclude_deposits_withdrawals` (default true). limit 1000, cursor. DOC + PROBED |
| `/v2/positions?user=` | Reconciliation; current holdings | `status`: OPEN (default, includes REDEEMABLE), REDEEMABLE, REDEEMABLE_LOST, MERGEABLE, CLOSED. `start`/`end` on `last_event_at`. `include_archived` for open. Fields include `avg_price`, `entry_cost_usdc` (ex fees), `entry_fees_usdc`, `total_cost_usdc`, `realized_pnl`, `current_price`, `redeemable`, `negative_risk`, `first_entry_at`, `last_event_at`. DOC + PROBED |
| `/v2/positions/snapshot?user=&date=` | Historical balances | Only 2025-12-31 onward; one walk per 30s; needs gzip. PROBED |
| `/v2/user-stats?user=` | Totals for reconciliation | `all_time_pnl`: `realized_market_pnl`, `realized_combo_pnl`, `fees_paid`, `maker_rebate`, `taker_rebate`, `reward_income`, `yield_income`, `trade_pnl` (pre-fee), `economic_pnl`, `volume`, `trade_count`. `deposits`/`withdrawals` were null for the test wallet. PROBED |
| `/v2/user-pnl?user=&interval=max&fidelity=1d` | Daily P&L curve for reconciliation | Not paginated. PROBED |
| `/v2/leaderboard?user=&time_period=all` | Realized lifetime P&L | Same internal ledger as user-stats: a consistency check, **not** an independent source. PROBED |
| `/v2/value?user=` | Portfolio value | PROBED |
| `/v2/tokens?token_id=` (max 50) / `?condition=` (max 10) | Resolution state and `final_price` per token | Can lag up to a minute. PROBED |
| `/v2/resolutions?condition=` (max 20) | Resolution records | 50-50 shows as price `0.5e18`. PROBED |
| `/v2/prices-history?token_id=` | Price history | `interval=max` gives the permanent 12h series (back to 2022-11-18) ending in a settlement point; 3h series permanent from July 2026. Fine grain retained at least: 1-min 7 days, 5-min 60 days, 30-min 90 days. Explicit `start`/`end` window max 15 days. 10,000 points per page. DOC + PROBED |
| `/v2/activity/combos`, `/v2/positions/combos` | Combo markets | DOC; not probed. Likely where the test wallet's two "A AND B" markets live |
| `/v2/trades` | Not used | Taker-only default; bare feed covers two months |

**Activity types** (DOC, openapi): `TRADE`, `SPLIT`, `MERGE`, `REDEEM` (includes auto-redeem), `CONVERSION`, `MIGRATION`, `REWARD`, `YIELD`, `MAKER_REBATE`, `TAKER_REBATE`, `REFERRAL_REWARD`, `DEPOSIT`, `WITHDRAWAL`, `DIRECTIONAL_SPLIT`, `DIRECTIONAL_MERGE`, `THRESHOLD_COMPOSE`, `THRESHOLD_DECOMPOSE`, `TIP`. Unknown values return 400. The ingester must fail loudly on a type it does not know rather than skip it.

**Row behaviour** (PROBED): TRADE `usdc_size` is cash moved including fees. REDEEM is one row per outcome token; a losing outcome has `usdc_size` 0 (per-outcome rows documented from 2026-08-10; whether older redemptions were back-filled is UNVERIFIED). SPLIT/MERGE carry `condition_id` and `usdc_size` with empty `token_id`. Rebates, rewards and yield are wallet-level daily lump sums with empty `condition_id` and `outcome_index` 999.

Added in Phase 2a (PROBED on the test wallet, 2026-11-30):
- **Not every REDEEM is per outcome.** 52 of 971 REDEEM rows have `outcome_index` 999 and an empty `token_id`: one row per market, all in 50-50-settled markets, all between 2026-10-18 and 2026-10-21. A further 19 REDEEM rows with a real `outcome_index` also have an empty `token_id`. The ledger cannot assume a token on REDEEM rows.
- `price` is `0` on every non-TRADE type except SPLIT, where it was `0.5` on all 15 binary-market splits (MERGE was `0`). Treat `price` as meaningful only on TRADE rows.
- Wallet-level rows (rebates, yield, rewards, deposits, withdrawals, tips) send `""` for `condition_id`, `token_id` and `side`; Phase 2a stores those as NULL in typed columns and keeps the payload verbatim.
- All `size`/`usdc_size` values had at most 6 decimals (no rounding was needed to store micro units); no numeric field was missing.
- The known identical-row case reproduced: 3 byte-identical TRADE rows in one transaction, kept as `dup_ordinal` 0, 1, 2.
- The test wallet's two condition ids without Gamma metadata are `0x03…`-prefixed combo condition ids (their TRADE rows carry token ids Gamma does not list).

Added in Phase 2b (PROBED on the test wallet, 2026-12-01):
- **`/v2/positions` has no "all statuses" request.** A comma-joined `status` returns `400 invalid position status`. Three walks are needed: `status` omitted (2 rows, both `OPEN`; `include_archived=true` is accepted and returned the same 2), `status=CLOSED` (947 rows, one page), `status=REDEEMABLE_LOST` (0 rows). Whether the default list also contains `REDEEMABLE_LOST` rows is UNVERIFIED (this wallet has none), so the snapshot counts keys seen in two lists instead of assuming.
- Position rows carry `token_id`, `proxy_wallet`, `condition_id`, `status`, `redeemable`, `current_size`, `total_size`, `realized_pnl` and more. The lists are sorted by a live value (the cursor carries `CURRENT_VALUE` or `REALIZED_PNL`, descending), so a row can cross a page boundary mid-walk on a wallet with more than one page of open positions.
- **`/v2/tokens?condition=` takes ONE comma-joined value** (max 10); repeated `condition` params return HTTP 400. This is the opposite of Gamma's `condition_ids`. It returns one row per token and a market can have tokens in two modules (`v1_ctf` and `binary`), each with `outcome_index`, `resolved` and `final_price` (`null` until resolved).
- **Gamma payouts and `/v2/tokens.final_price` agree for all 841 settled markets of the test wallet** (0 unconfirmed, 0 in conflict; 85 requests, about 45s at 2 requests per second, done once because agreed settlements are not re-checked).
- `/v2/user-stats` returns `{data:{…}}` with `all_time_pnl` nested; `deposits`, `withdrawals` and `cashflow_net` were `null`.

## Gamma API (`https://gamma-api.polymarket.com`)

No auth. Limits (DOC): general 4,000 / 10s; `/markets` 300; `/events` 500; `/public-search` 350.

| Endpoint | Use | Notes |
|---|---|---|
| `/markets?condition_ids=…` | Market metadata, rules, payouts | **`closed` defaults to false**: query once with `closed=true` and once with `closed=false`. Page size silently caps at 100. Batches of 40 ids worked. Add `include_tag=true` for tags. **Ids must be repeated params** (`condition_ids=a&condition_ids=b`); a comma-joined value returns `[]` with HTTP 200 (PROBED 2026-11-30). Resolved markets show `umaResolutionStatus: "resolved"` (841 of 842 for the test wallet; the other was the open market). PROBED |
| `/markets/keyset`, `/events/keyset` | Bulk listing | Cursor, limit 100; plain `offset` fails past a few thousand. PROBED |
| `/public-search?q=&search_profiles=true` | Handle → wallet | Fuzzy; match `name` exactly ourselves, then confirm with `public-profile`. No documented exact-lookup endpoint. **Profiles without a chosen username** have an address-like `name` (test wallet: `0xd485Cb3aFE838F3DdfdAC69fc14d3b7109E6E57`, 39 hex digits) while their polymarket.com URL shows a truncated lowercase form (`/@0xd485cb3afe8`), so an exact match fails; Phase 2a accepts a unique prefix match among address-like names only. PROBED |
| `/public-profile?address=` accepts an owner (EOA) address too | Owner → proxy wallet | Docs: "proxy wallet or user address"; returns `proxyWallet`. 404 when there is no profile. DOC |
| `/public-profile?address=` | Wallet → profile | PROBED |
| `/market-clarifications` | Rule clarifications | New 2026-11-25. PROBED |

Market fields we store: `conditionId`, `questionID`, `clobTokenIds`, `outcomes`, `outcomePrices` (payouts once resolved, e.g. `["0.5","0.5"]`), `closed`, `closedTime`, `endDate`, `gameStartTime`, `umaResolutionStatus`, `automaticallyResolved`, `resolvedBy`, `description` (the rules text), `resolutionSource`, `fallbackResolutionType`, `negRisk`, `negRiskMarketID`, `sportsMarketType`, `feesEnabled`, `feeType`, `feeSchedule`, `tags`, `version` ("v1" CTF, "v2" PositionManager). `category` is usually null; categorise from tags.

Resolution cross-check for a 50-50 market (PROBED): Gamma `outcomePrices` 0.5/0.5; CLOB `/markets/{cid}` both tokens `winner:false, price:0.5`; `/v2/tokens` `final_price` 0.5.

## CLOB API (`https://clob.polymarket.com`)

Public: `/markets/{condition_id}` (tokens, `winner`, fee descriptor), `/book`, fee-rate and tick-size routes. Per-wallet trades are authenticated and own-account only (401 without a key), so the CLOB is not a history source. The old CLOB `/prices-history` is superseded by `/v2/prices-history`. (PROBED + DOC)

## Fees (DOC: `docs.polymarket.com/trading/fees.md`)

fee = shares × rate × p × (1 − p), taker only. Rates since 2026-11-20: sports 0.05; BTC 5/15-minute 0.05; other crypto 0.01; finance, tech, election politics, general, combos 0.05; non-election politics, economics, culture, weather, mentions 0.01; geopolitics 0. Sports moved from 0.03 to 0.05 on 2026-07-10. Fees began in January 2026 on a few markets and broadened on 2026-03-30; before 2026 most markets charged none. Always read the rate from the market's `feeSchedule`. Rebates and rewards arrive as activity rows.

## On-chain and indexers

| Option | Status at $0 |
|---|---|
| Polymarket subgraphs (Goldsky) | Dead. PROBED |
| Goldsky Feeds | Paid ($10 per million rows, or pay-per-request). PROBED from spec |
| CryptoHouse (free ClickHouse) | Stale: fills stop 2026-01-05. Historical use only. PROBED by sub-agent |
| Dune | Free tier has no API. DOC |
| Bitquery, Allium | No usable free tier. DOC / UNVERIFIED |
| Raw Polygon RPC `eth_getLogs` | Possible but slow: free tiers cap block ranges (Alchemy 10 blocks; others need a key). Not validated from this machine |

Contracts (Polygon, DOC `docs.polymarket.com/resources/contracts.md`): CTF `0x4D97DCd97eC945f40cF65F87097ACe5EA0476045`; CTF Exchange V2 `0xE111180000d2663C0091e4f400237545B87B996B`; NegRisk CTF Exchange V2 `0xe2222d279d744050d28e00520010520000310F59`; NegRisk Adapter `0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296`; pUSD `0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB`; ExchangeV3 `0xe3333700cA9d93003F00f0F71f8515005F6c00Aa`. Legacy (pre-2026-04-28, from Polymarket's GitHub, not on the current docs page): CTF Exchange `0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E`, NegRisk Exchange `0xC5d563A36AE78145C45a50134d48A1215220f80a`, USDC.e `0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174`. Take the full current list from the docs page when the backfill is built.

Events for a future backfill: ERC-1155 `TransferSingle`/`TransferBatch` (balances, transfers); CTF `PositionSplit`, `PositionsMerge`, `PositionsConverted`, `PayoutRedemption`, `ConditionResolution`; exchange `OrderFilled`, `OrdersMatched`, `FeeCharged`; plus the Protocol V2 equivalents.

## Sports resolution rules (tennis, as the worked example)

There is no general sports-rules page; the governing text is each market's `description`. Store it per market and classify from the text, never from dates. History of the tennis match-winner template (PROBED via Gamma by a sub-agent; sampled, not exhaustive):

| Markets created | Canceled / not played | Retirement after start | Walkover |
|---|---|---|---|
| Jan-Jul 2025 | 50-50 | no clause | no clause |
| about Sep 2025 | 50-50 | — | player who advances |
| Nov 2025 - Aug 2026 | 50-50 (7-day deadline) | player who advances | **50-50** |
| late Aug 2026 - now | 50-50 (14-day deadline) | player who advances | **50-50** |

Set, totals and handicap markets have their own clauses and commonly settle 50-50 when the match is not completed.

## Source of record per data type

| Data | Primary | Check |
|---|---|---|
| Trades, splits, merges, conversions, redemptions, income | `/v2/activity` (`start=1`, ascending, all types) | `/v2/positions`, `/v2/user-stats`; chain logs later |
| Deposits, withdrawals, tips | `/v2/activity` with `exclude_deposits_withdrawals=false` and `type` including `TIP` | — |
| Transfers | none | balance mismatch against `/v2/positions`; chain logs later |
| Market metadata and rules | Gamma `/markets` | CLOB `/markets/{cid}` |
| Payouts | `/v2/tokens.final_price` | Gamma `outcomePrices`; redemption cash per share |
| Prices | `/v2/prices-history` | — |
| Wallet P&L | our ledger | `/v2/user-stats`, `/v2/user-pnl` (consistency only) |

Polling budget: 1-2 requests per second is far inside every documented limit and is what the shared limiter should default to.

## Open questions

- Coverage of 2020-2022 AMM-era trades in v2 activity.
- Whether `CONVERSION` rows carry per-leg token detail.
- Whether identical activity rows are always distinct fills (needs a chain cross-check).
- Shape of the Protocol V2 activity types (`DIRECTIONAL_*`, `THRESHOLD_*`) and the combos endpoints.
- Real throttling behaviour under a sustained multi-hour backfill.
- Whether activity cursors expire (no expiry field in the payload; only signature tampering was tested). Phase 2a handles any 400-on-cursor deterministically either way.
- Why some REDEEM rows (52 in 50-50 markets, 2026-10-18 to 10-21) are market-level with no token, and whether that is a backfill artefact.

## Found by the Quant Auditor (2026-12-01, test wallet)

- On the 52 market-level REDEEM rows (`outcome_index` 999), `size` equals `usdc_size`: it is cash, not shares burned. Holdings rebuilt from the raw rows equal 2 × `usdc_size` in all 52 (within 2 micro-units), consistent with the 0.5 payout. Phase 3 must not read `size` as shares on these rows.
- Of 971 REDEEM rows, cash matches the stored payout exactly on 648, within 1 micro-unit on 270, via rebuilt holdings on the 52 above; 0 contradict it; 1 is not derivable (combo market without metadata). Only 2 rows paid $0, so the losing side is barely tested by this wallet.
- `/v2/tokens` rows of the `v1_ctf` module carry Gamma's `clobTokenIds` at the same `outcome_index` (20 of 20 sampled). `binary`-module rows have token ids that are not on Gamma; only the `outcome` label aligns them. The response has no pagination field, so a truncated answer would not be signalled.
- A JSON number with 17 or more significant digits loses digits in `JSON.parse` before conversion (5 of 1,675 random such values were off by one micro-unit); such values are counted as inexact.

## Neg-risk conversions and transfers (wallet search, 2026-12-01)

Public unauthenticated GETs only. Scripts, raw responses and the request log were in a session scratchpad and are not kept; the requests are listed at the end. "Verified" means seen in API responses; nothing here was checked against chain logs.

**Fixture wallets for Phase 3** (test cases only; nothing specific to them may be hardcoded)
- Conversions: `0x6742ccce2e1f47f1d7ecd7e3e0f8e6b779bcb476` (615 activity rows, complete walk, 4 CONVERSION rows, all with `usdc_size` 0) and `0xb994506ea08bc59adbbf1b341fb71014b7e75673` (1,939 rows, 2 CONVERSION rows, one carrying cash).
- Transfers: `0x7f9b4b224de82852c1caab5181e533e1d573fa2e` (1,761 rows, complete walk; 9 tokens whose balance the activity does not explain, none in neg-risk markets). Also `0x4526964246242015bfa78c294033565be6797a45` (one token exactly 5,000 shares over; history above 6,000 rows, not walked) and `0xee6ef1a146f3b528451d3c51a523bf144482524f` (2 positions, zero activity rows of any type, `user-stats` null).
- Conversions are common: 52 of 140 holder wallets probed had CONVERSION rows.

**CONVERSION row shape (verified on 77 rows across 4 wallets)**
- `condition_id` is the event's `negRiskMarketID` (last byte `00`), not a market condition id. A join on market `condition_id` finds nothing; each market's `questionID` is that id plus the market's index. `title`, `slug` and `event_slug` are the event's.
- `token_id` and `side` are `""`, `outcome_index` is 999, `price` is 0. Nothing is null.
- `size` is the shares converted per position. The row does not say which NO positions were given up or which YES positions were received.
- Each CONVERSION row was the only row in its transaction.
- Inferred, one worked example: `usdc_size` = (k − 1) × `size`, where k is the number of NO positions converted. `usdc_size / size` was exactly 0, 1 or 2 on every row seen.
- Converted-in YES shares have no activity row at all. In one rebuilt case (100 Tesla NO converted) the wallet received 100 YES in each of the other 8 named markets and none in the 18 placeholder markets (inferred: placeholders get none, or `/v2/positions` hides them).
- On both complete conversion wallets, every activity-against-positions mismatch sits inside a conversion event (32 of 32 and 5 of 5); all other tokens reconcile exactly.
- A converted token that was later redeemed can have no row in `/v2/positions` at all (23 tokens on one wallet).

**Transfers**
- Transferred-in shares have no activity row. They show as `current_size` above what the activity explains, as a SELL or REDEEM before any acquisition, or as a position with no activity at all.
- In `/v2/positions`, `total_size` appears to count only acquisitions that are in the activity, `current_size` includes transferred shares, and Polymarket still assigns them a cost basis (`avg_price`, `entry_cost_usdc`, `realized_pnl`) of unknown origin. Verified on 3 wallets.
- Not settled without chain logs: "transfer" versus "rows missing from the activity API".

**Other API facts found**
- `/v2/positions?status=REDEEMABLE_LOST` returned rows whose `status` is `REDEEMABLE`, every one also in the default list (11/11, 11/11, 13/13, 290/290 on four wallets). Summing the lists double-counts. (The test wallet's list was empty, so its snapshot was unaffected; the snapshot counts repeated keys.)
- `/v2/user-stats.trades` is not a row count (66 for a wallet with 1,655 TRADE rows).
- `/v2/holders` amounts are net across outcomes unless `include_pnl=true`.
- At about 2 requests per second from two overlapping processes the API answered with connection resets and one read timeout, not HTTP 429.
- The activity and positions endpoints can briefly lag each other on a live market (a 45-share gap vanished on re-run).
- About 0.0065 shares of dust remained after converted YES was sold, while the position showed CLOSED with 0.

**Requests**: `/v2/activity?user=<w>&type=CONVERSION&start=1&limit=1000`; `/v2/activity?user=<w>&start=1&limit=1000&sort_direction=ASC` plus a `type=TIP` walk; `/v2/holders?condition=<cid>&limit=40&min_balance=1&include_pnl=true`; `/v2/activity?user=<w>&condition=<cid>&start=1&limit=1000`; `/v2/positions?user=<w>&limit=500` plus `status=CLOSED` and `status=REDEEMABLE_LOST`; Gamma `/events?slug=<slug>`.
