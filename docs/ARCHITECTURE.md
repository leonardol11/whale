# Architecture

Status: sections 1-2 describe the code as it is (audited 2026-11-30, commit `437519f` plus one uncommitted line in `lib/settlement.js`). Sections 3 onward are a **proposal**, except the parts marked **built (Phase 2a)**: `research/db`, `research/sources`, `research/sync/{wallet-sync,market-sync,pipeline,runs}.js`, `research/cli.js` and the 2a tables in §4.

## 1. Current system

| Piece | Where | Runs on |
|---|---|---|
| Live whale feed page | `index.html` (one file, inline CSS + one script, no build) | Vercel (static) and local |
| Trader lookup page | `trader.html` | Vercel and local |
| Trader lookup function | `api/trader.js` → `lib/trader-stats.js` (60s max, 40s read budget) | Vercel |
| Bun server: SSE feed, quotes, config, lookup, copy bot | `server.js` (port 8777) | local only |
| Market websocket + discovery | `lib/market-stream.js` | local only |
| On-chain fill attribution (`OrdersMatched`, taker side) | `lib/settlement.js` | local only |
| Copy-trading bot | `lib/trader.js`, `exchange.js`, `risk.js`, `sizing.js`, `whale-score.js`, `scripts/authorize-session-key.js` | local only, **out of scope, walled off** |

Trader lookup today: resolve the wallet (Gamma `public-search`, then a scrape of the profile page as fallback), read closed and current positions from Data API `/v2/positions`, read `/v2/user-stats` and `/v2/value`, and compute aggregates in memory. Nothing is persisted. No trade-level data is fetched. The response is one aggregate JSON object with the top 25 hidden losers.

Tests: 64 pass (`bun test`). No tests cover `server.js`, `settlement.js`, `market-stream.js` or `trader.html`.

### Reuse, refactor, missing

**Reuse as is**
- `getJson` retry/backoff with Retry-After and 410 handling (`lib/trader-stats.js:35-59`)
- `parseQuery` (`:63-81`) and the profile search (`:83-98`)
- Settlement ABI, exchange addresses, RPC failover and chain check (`lib/settlement.js:6-46`, `:91-138`) for the deferred on-chain backfill
- CSS tokens and dark palette, `esc()`, table styles (`trader.html:9-24`, `:86-101`), formatters (`index.html:559-592`), CSV/JSON export (`trader.html:247-267`)
- SSE plumbing (`server.js:74-90`, `:355-377`) for sync progress

**Refactor**
- Shared front-end code: tokens and helpers are copy-pasted between the two pages and the two USD formatters disagree. Extract to shared ES modules, still no build.
- `resolveWallet`: cache handle→wallet, keep the HTML scrape behind a clearly marked fallback.
- `cell()` in `trader.html:187` takes raw HTML; escape by default before building dense tables.
- Win-rate logic: replaced by the new engine (see `QUANT_METHODOLOGY.md` §9). Two more copies of win-rate logic exist (`lib/whale-score.js`, `index.html:492-515`); leave them, they serve the feed and the bot.

**Missing**
- Trade-level ingestion, persistence, sync state, a shared rate limiter, a P&L engine, per-position and per-trade endpoints, table UI, the AI tool layer, and any local-only guard on the server.

### Weaknesses that matter for this project

1. The time budget is soft. The deadline is checked between pages only, and one `getJson` call can run about 80s through its retries, so a slow page near the 40s mark can exceed Vercel's 60s and return nothing (inferred from code, not observed).
2. Reports are recomputed on every request; the only cache is 60s.
3. No shared rate limiter: the lookup (12 concurrent windows), the browser's per-wallet stats and the feed all draw on the same per-IP limits.
4. `server.js` binds all interfaces (Bun default, assumption) with no auth and no Origin check; `POST /api/config` and `POST /api/bot` accept cross-origin "simple" requests. A local database and AI endpoints must not inherit this.
5. `POLYMARKET_SESSION_KEY`'s first 6 characters are logged (`server.js:294`). Bot code, not ours to change in this project, but worth knowing.
6. `.vercelignore` does not exclude `.gstack/`; a CLI deploy could publish local browse logs (assumption about Vercel CLI defaults; check before the next deploy).

## 2. Constraints decided with the user (2026-11-30)

- Single user, local-first, on the user's Mac. Near-$0 monthly cost.
- Research only: no keys, signing, custody or execution in any new code.
- The copy bot stays untouched; new code never imports it or reads its env vars.
- Vercel keeps serving the current public pages unchanged.

## 3. Proposed system

```
                    ┌───────────────────────── research-server.js (127.0.0.1:8778) ─────────────────────────┐
 browser            │                                                                                      │
 research.html ───▶ │  HTTP API ──▶ query layer ──▶ SQLite (data/research.db, WAL)                          │
   (ES modules)     │      │                              ▲            ▲             ▲                      │
        ▲           │      │ SSE progress                 │            │             │                      │
        └───────────│──────┘                        sync worker    quant engine    AI agent                 │
                    │                               (in-process    (pure functions  (tool loop;             │
                    │                                job queue)     over ledger)     tools = query layer)   │
                    │                                    │                               │                  │
                    └────────────────────────────────────│───────────────────────────────│──────────────────┘
                                                         ▼                               ▼
                                  Polymarket Data / Gamma / CLOB APIs            LLM provider (key in
                                  through ONE rate limiter + retry               local .env, server-side)
```

Decisions (see `DECISIONS.md` for reasons):

- **Separate entrypoint** `research-server.js`, new code under `research/`. It shares no process and no imports with `server.js`, which is the cleanest wall around the bot and leaves the live feed untouched.
- **SQLite through `bun:sqlite`** (built into Bun; zero new dependencies). WAL mode, one writer.
- **No external worker or queue.** Sync runs as an in-process job with state in SQLite, so a killed process resumes from the last committed page. Local runs have no 60s limit, which removes the timeout and partial-report problem at its root.
- **Three strict layers**: raw (API payloads as received, with provenance) → ledger (normalized, typed) → derived (engine output, versioned, disposable). Derived tables can always be dropped and rebuilt.
- **The browser never computes a financial figure.** It renders API output including completeness and staleness flags.

### Directory layout (proposed)

```
research-server.js          entrypoint, binds 127.0.0.1
research/
  cli.js     sync | status | dump                                     (built, 2a)
  db/        migrations/NNN_*.sql, migrate.js, db.js, dump.js         (built, 2a)
  sources/   http.js (limiter+retry), data-api.js, gamma.js, resolve.js (built, 2a); clob.js
  sync/      wallet-sync.js, market-sync.js, pipeline.js, runs.js     (built, 2a); jobs.js, price-sync.js, completeness.js
  engine/    engine.js (entry), rows.js, ledger.js, cost-basis.js, markets.js, metrics.js, identities.js, balance-check.js,
             reconciliation.js, reference.js, decimal.js, aggregate.js, loader.js, store.js, version.js, fixtures/   (built, 3b); patterns.js (3c)
  api/       routes.js, validate.js
  ai/        provider.js, adapters/, tools/, workflow.js, report.js
  test/      fixtures/, *.test.js
web/         research.html, js/ (modules), css/tokens.css
data/        research.db   (gitignored)
```

### Sync design

Per wallet, per stream (`activity`, `positions_closed`, `positions_current`, `user_stats`), state lives in `sync_state`.

1. **Resolve** handle → wallet once; cache in `wallets` with the method used.
2. **Backfill** (built, 2a) `/v2/activity?start=1&sort_direction=ASC&exclude_deposits_withdrawals=false&limit=1000` by cursor, re-sending identical filters on every page. **Two streams per wallet**, each with its own cursor and `sync_state` row: `activity` omits `type` (the API then returns every type except `TIP`, including any type added later, which our known-type check then stops on), and `activity_tip` sends `type=TIP` (opt-in). Naming all 18 types explicitly would also work today (verified identical) but would silently filter out any future type. Rows are stored under their own `proxy_wallet`, with `query_wallet` recording which feed produced them. An unknown `type`, a malformed row or out-of-order timestamps stop the sync before anything from that page is written. After each page, in one `BEGIN IMMEDIATE` transaction: insert raw rows, advance the cursor checkpoint, with an optimistic check that the checkpoint did not move underneath. A kill loses at most the in-flight page.
   - **Rejected cursor** (HTTP 400 on a request carrying a cursor): delete the stream's rows with `ts ≥ last_committed_ts`, restart the walk at `start=last_committed_ts` (inclusive), at most 3 times per run, then stop with a resumable error.
   - **Filter change**: if the stored `filters_json` differs from the code's, that stream is wiped and re-backfilled (logged).
3. **Incremental** (built, 2a): refetch `[last_ts − overlap, now]` (default overlap 3600s) completely into memory, then **replace** that window in one transaction (delete rows with `ts ≥ window_start`, insert the fetched rows). If any stored row in the window is absent from the response (compared by `row_hash` with multiplicity, not by row count), nothing is changed and the sync stops (`--allow-shrink` overrides), so a degraded response can never delete history; a change to display text only is not a lost row. The window cannot see a row that appears later with an older timestamp, so a **full re-walk** (window start = 1) runs on every sync for streams of at most 5,000 rows, every 7 days up to 200,000 rows, and above that only with `--full`, because the window is held in memory (`sync_state.last_full_walk_at`, migration 002). Both walks stop on a repeated cursor or more than three consecutive empty pages that claim more data. Stored filters are compared by content, not by serialisation.
4. **Dedup by window replacement, not by key.** Activity rows have no unique id, and genuine identical rows exist (three identical fills inside one transaction were observed), so a composite-key upsert would silently delete real trades. Each raw row stores `row_hash` (sha256 of all ledger-relevant fields as received: proxy_wallet, timestamp, condition_id, type, size, usdc_size, transaction_hash, price, token_id, side, outcome_index) and `dup_ordinal` (0, 1, 2… among identical rows, counted across page boundaries), with `UNIQUE(query_wallet, stream, row_hash, dup_ordinal)` as a safety net; `seq` keeps the API's order within a timestamp.
5. **Markets** (built, 2a): every `condition_id` in `raw_activity` without fresh metadata is fetched from Gamma in batches of 40 (repeated `condition_ids` params), once with `closed=true` and once with `closed=false`, `include_tag=true`. A market is `final` (never refetched) when `closed` and `umaResolutionStatus = resolved` and `outcomePrices` are a settlement vector (exactly one outcome at 1, or an even split summing to exactly 1; D-20); only then are payouts stored, and stored finals are re-checked against that rule on every market sync. Other markets refresh after a TTL (default 6h). Ids Gamma does not return get a `metadata_status = 'missing'` row.
6. **Prices**: only for tokens with open inventory, plus on-demand history for drill-down charts.
7. **Settlements, snapshots, completeness** (built, 2b): after markets, every final market's Gamma payout is checked against `/v2/tokens.final_price` (10 ids per call, agreed rows never re-checked, others after 6h); then `/v2/positions` (three lists) and `/v2/user-stats` are captured as the wallet's latest snapshot; then the completeness record is computed and stored, also when the run fails. The reconciliation itself (ledger against these snapshots) is Phase 3.
8. **Engine run** (built, 3b): after the snapshots, `research/engine/store.js` loads the wallet's stored rows (`loader.js`, read only), runs the pure engine (`engine.js`; spec in `QUANT_METHODOLOGY.md`) with `as_of` = the time of the sync, and stores the whole output as one JSON document in `engine_runs` (latest per wallet, tagged with `engine_version` and `sync_run_id`; D-55). The completeness record is computed after it and takes the engine's identity, balance, data-gap and comparable-market results as checks. An engine failure does not fail the sync; it becomes a failed check. `bun research/cli.js engine <wallet>` recomputes from stored data without the network. Per-position tables (`positions`, `position_legs` below) are not built; they wait for the UI.

All HTTP goes through `sources/http.js` (built, 2a; a static test enforces it): one token bucket per host (default 2 req/s, burst 1), bounded concurrency (default 4), retry on 429/5xx/network errors with exponential backoff honouring `Retry-After`, a hard per-request deadline (default 120s) covering every attempt, wait and retry, immediate failure on HTTP 410, no redirects followed, a 16 MB response cap, rejection of limiter settings that would switch a limit off, and counters (requests, retries, rate-limited, server/network errors) readable globally and per call. Each sync invocation writes one `sync_runs` row with those counters and the pid that started it; a run left `running` is marked `interrupted` by the next run only if that process is gone.

Cache invalidation is by construction rather than TTL guessing: derived rows are valid only for the `(engine_version, sync_run_id)` they name. A new sync or engine version makes them stale and triggers recompute. AI reports record the snapshot they were written from and show "data has changed since this report" when it is no longer current.

### API surface (local)

`GET /api/r/resolve?q=` · `POST /api/r/wallets/:w/sync` · `GET /api/r/wallets/:w/status` (SSE) · `GET …/overview?range=` · `GET …/positions` · `GET …/transactions` · `GET …/analytics/:name` · `GET …/reconciliation` · `POST …/reports` · `POST …/chat` · `GET …/export.(csv|json)`

All list endpoints are paginated and filterable server-side, so the browser never holds a full history. Mutating routes require `Content-Type: application/json` and an Origin check against `http://127.0.0.1:8778`.

**Built in 2b:** `GET /api/r/health`, `GET /api/r/resolve?q=`, `POST /api/r/wallets/:w/sync` (body `{full?, allowShrink?}`; 202 with the job, 429 when 2 jobs are running) and `GET /api/r/wallets/:w/status` (JSON, or SSE with `Accept: text/event-stream`). `:w` is a 40-hex address only; an owner address that resolves to a different trading wallet is refused. SSE events are `status`, `progress`, `done` or `error`, then a final `status` and the stream closes; each event is one JSON line, with a `: keepalive` comment every 15s. The Host, Origin and `Sec-Fetch-Site` checks apply to GET as well as POST, and no `Access-Control-*` header is sent. Jobs live in memory (`research/sync/jobs.js`): one per wallet, 2 at once. Bun's `idleTimeout` is not reset by server writes, so SSE responses are exempted with `server.timeout(request, 0)`. The other routes are not built.

## 4. Schema (proposal, SQLite)

Conventions: addresses lowercase text; money in integer micro-USDC; shares in integer micro-shares; times as unix seconds; every table has `fetched_at` or `computed_at`.

```sql
-- identity (built, 2a; exact DDL in research/db/migrations/001_init.sql)
wallets(address PK, name, pseudonym, profile_json, profile_created_at, resolved_via, created_at, fetched_at)
wallet_aliases(query PK, address FK, resolved_via, fetched_at)        -- lowercased handle → address cache, 7-day TTL

-- reference data
markets(condition_id PK, metadata_status ok|missing, gamma_id, question_id, question, slug, event_id, event_slug,
        neg_risk, neg_risk_market_id, market_type, version, game_start_at, end_at, closed, closed_at,
        resolution_status, automatically_resolved, resolved_by, outcomes_json, outcome_prices_json,
        payouts_json,                                   -- e.g. ["0.5","0.5"], only when final
        rules_text, resolution_source, fallback_resolution_type, fees_enabled, fee_type, fee_schedule_json,
        tags_json, final, raw_json, first_requested_at, fetched_at)                    -- built, 2a
outcome_tokens(token_id PK, condition_id FK, outcome_index, outcome_label, payout_raw, payout_micro)  -- payout NULL until final; built, 2a
categories(tag_slug PK, category, mapping_version)                                   -- versioned tag → category map

-- raw layer (immutable, as received)
raw_activity(id PK, query_wallet FK, stream, seq, proxy_wallet, ts, type, condition_id, token_id, side, outcome_index,
             size_micro, usdc_size_micro, price, tx_hash, row_hash, dup_ordinal, payload_json, sync_run_id FK, fetched_at,
             UNIQUE(query_wallet, stream, seq), UNIQUE(query_wallet, stream, row_hash, dup_ordinal))   -- built, 2a
snapshots(id PK, wallet FK, kind positions|user_stats, sync_run_id, started_at, completed_at, rows, detail_json)   -- built, 2b; latest per wallet and kind
raw_positions(snapshot_id FK, list current|closed|redeemable_lost, seq, proxy_wallet, token_id, condition_id, status, redeemable,
              current_size_micro, total_size_micro, realized_pnl_micro, payload_json, PRIMARY KEY(snapshot_id, list, seq))  -- built, 2b
raw_user_stats(snapshot_id PK FK, payload_json)                                       -- built, 2b

-- ledger layer (normalized)
transactions(id PK, wallet, ts, seq, kind, condition_id, token_id, shares_delta, cash_delta, fee_derived,
             price, tx_hash, raw_activity_id, source)        -- kind: BUY SELL SPLIT MERGE REDEEM CONVERSION TRANSFER_IN TRANSFER_OUT INCOME
settlements(condition_id PK FK, status agree|unconfirmed|conflict, kind binary|split, payouts_json, tokens_payouts_json,
            tokens_detail, closed_at, tokens_checked_at, updated_at)                  -- built, 2b: Gamma payout checked against /v2/tokens (D-23)
completeness(wallet FK, sync_run_id FK, grade, ceiling, checks_json, computed_at, PRIMARY KEY(wallet, sync_run_id))   -- built, 2b (D-24)
prices(token_id, ts, price, source, fetched_at, PRIMARY KEY(token_id, ts))

-- derived layer (disposable, versioned)
engine_runs(wallet PK FK, sync_run_id FK, engine_version, as_of, rows, ms, result_json, computed_at)   -- built, 3b: the engine's whole output, latest per wallet (D-55)
positions(id PK, wallet, condition_id, episode, opened_at, closed_at, status,     -- open | closed | resolved_unredeemed
          cost, proceeds, realized_pnl, unrealized_pnl, mark_ts, mark_stale, fees, flags_json,
          engine_version, sync_run_id)
position_legs(position_id, token_id, shares_bought, shares_sold, shares_redeemed, avg_cost, avg_exit, payout)
analytics_snapshots(wallet, name, range, params_hash, result_json, n, n_null, completeness,
                    engine_version, sync_run_id, computed_at, PRIMARY KEY(wallet, name, range, params_hash, sync_run_id, engine_version))
reconciliations(wallet, sync_run_id, engine_version, check_name, expected, actual, diff, detail_json, computed_at)

-- sync and provenance
sync_state(wallet, stream, status backfilling|complete, filters_json, walk_start, cursor, last_ts, oldest_ts, rows, pages,
           cursor_fallbacks, backfill_done_at, last_incremental_at, last_run_id, error, updated_at, PRIMARY KEY(wallet, stream))  -- built, 2a
sync_runs(id PK, wallet, kind, started_at, finished_at, status running|ok|error|interrupted, requests, rows, retries,
          rate_limited, error, detail_json)                                                                 -- built, 2a

-- AI
ai_reports(id PK, wallet, model, provider, sync_run_id, engine_version, report_json, tokens_in, tokens_out, cost_usd, created_at)
hypotheses(id PK, report_id, wallet, statement, status, confidence, created_at)   -- supported | contradicted | untestable
evidence(id PK, hypothesis_id, direction,          -- for | against
         label,                                     -- verified | statistical_observation | hypothesis | speculation | missing_data
         tool_name, tool_args_json, tool_result_hash, position_ids_json, note)
ai_tool_calls(id PK, report_id, seq, tool_name, args_json, result_json, ms, valid)   -- full audit trail
```

Phase 2a column notes: empty strings from the API (`condition_id`, `token_id`, `side` on wallet-level rows) are stored as NULL in the typed columns; `outcome_index` 999 and `price` 0 are stored as received (the API's "not applicable" markers) and the ledger must treat them as such; the payload keeps everything verbatim. Test wallet: 27.8 MB on disk (raw_activity 13.5 MB, markets 7.9 MB mostly `raw_json`), larger than the 10 MB estimated below.

Indexes: `transactions(wallet, ts)`, `transactions(wallet, condition_id)`, `positions(wallet, sync_run_id, closed_at)`; built in 2a: `raw_activity(query_wallet, stream, ts)`, `raw_activity(proxy_wallet, ts)`, `raw_activity(condition_id)`, `outcome_tokens(condition_id)`.

Size check: the test wallet (10,365 activity rows, 844 markets) is about 10 MB raw. A wallet with a million rows is around 1 GB, which SQLite handles; engine work for such wallets is streamed per market rather than loaded whole.

## 5. Security

- Research server binds `127.0.0.1` explicitly; Origin and content-type checks on every mutating route.
- LLM keys only in a gitignored `.env` read by `research-server.js`; never sent to the browser, never logged.
- API text is untrusted everywhere: escaped on render, and passed to the LLM only inside tool results, never in system prompts.
- AI tools are read-only against the database and take validated, bounded arguments.
- No code path from `research/` to the copy bot; a test asserts that no module under `research/` imports the bot files or reads `POLYMARKET_*` / `COPY_*` env vars.
