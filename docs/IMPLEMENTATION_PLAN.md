# Whale Watch research platform: implementation plan

Phase 1 deliverable, 2026-11-30. Planning only; no application code was changed.

Labels used throughout: **[V]** verified fact (read in code, in official docs, or observed in a live call this session), **[P]** proposal, **[A]** assumption.

Companion docs: `ARCHITECTURE.md` (current system, proposed design, schema), `QUANT_METHODOLOGY.md` (metric specs), `DATA_SOURCES.md` (API facts), `DECISIONS.md`, `PROGRESS.md`.

---

## 1. Summary

- Build a local-first research tool next to the existing app: a separate Bun server on 127.0.0.1, a SQLite file, a deterministic P&L engine working from the wallet's full activity ledger, a terminal-style page, and later an LLM agent that can only call the engine's tools. [P]
- The current trader lookup cannot be extended into this. It reads Polymarket's pre-aggregated positions, stores nothing, and never fetches a trade. Its "true win rate" idea is sound; its implementation has to be replaced. [V]
- The single most important finding of discovery: Polymarket's `/v2/activity` endpoint returns a wallet's full event history (trades, splits, merges, redemptions, rebates, rewards, yield) with cursor paging, and a cash-flow reconstruction from it reproduced Polymarket's own P&L for the test wallet to within 0.4%, with the gap explained. The whole plan rests on that endpoint. [V]
- Vercel alone is not enough and is not needed. No hosted database, no worker service, no paid data. Infrastructure cost is $0; LLM cost is cents per month on the cheap default. [P]
- Test wallet: the claim is substantially confirmed. Net trading profit is about $158k (the "$171k" is Polymarket's figure before $13.8k of fees), 97% of it from tennis and 94% from markets that settled 50-50. Details in §19. [V]

## 2. Current architecture and what is reusable

See `ARCHITECTURE.md` §1 for the full map. In short [V]:

- Two static pages (`index.html` live feed, `trader.html` lookup) and one Vercel function (`api/trader.js`). A local Bun server (`server.js`) adds the websocket feed, on-chain attribution and a copy-trading bot.
- Stack: Bun, vanilla JS, no build step, one dependency (`viem`). 64 tests pass.
- Reusable: the HTTP retry helper, query parsing and profile search, settlement ABI and RPC failover (for a later on-chain backfill), the CSS tokens and table styles, formatters, CSV/JSON export, SSE plumbing.
- Not reusable for the engine: `traderReport` and `computeStats`.

## 3. Weaknesses and technical debt

Ranked by impact on this project [V unless marked]:

1. No trade-level data and no persistence anywhere in the lookup.
2. The 40s budget is soft; in-flight retries can overrun Vercel's 60s and return nothing instead of a partial report [inferred from code].
3. Missing values become 0 in `num()` (`lib/trader-stats.js:28`).
4. `/v2/positions` omits markets that exist in the wallet's activity (19 of 844 for the test wallet), so anything built on it is silently incomplete.
5. A 50-50 resolved position that was never redeemed is classified "pending" forever (`:271-273`).
6. No shared rate limiter across lookup, feed and browser calls.
7. `server.js` has no localhost binding, auth or Origin check on its POST routes [binding is an assumption about Bun's default].
8. Front-end code is copy-pasted between pages; two USD formatters disagree; no shared modules.
9. No tests for the server, settlement or stream code.

## 4. Verified API capabilities and limits

Full table in `DATA_SOURCES.md`. What the design depends on:

| Capability | Status |
|---|---|
| `/v2/activity?user=&start=1` pages a wallet's whole history by cursor, 1000 rows per page | [V] 10,365 rows in 11 pages for the test wallet |
| Activity types: TRADE, SPLIT, MERGE, REDEEM, CONVERSION, REWARD, YIELD, MAKER_REBATE, TAKER_REBATE | [V] observed, and `type=TRANSFER` is rejected as unknown |
| TRADE `usdc_size` includes fees; no fee field, no log index, no unique row id | [V] |
| Genuinely identical activity rows occur | [V] three identical fills in one transaction |
| `/v2/positions` (cursor, `status=CLOSED`, time windows) gives Polymarket's own per-token P&L, net of fees | [V] sum equals `user-stats.realized_market_pnl` to the cent |
| `/v2/user-stats` gives totals: realized, fees, rebates, rewards, yield, volume, trade count; `deposits`/`withdrawals` are null | [V] |
| Gamma `/markets?condition_ids=` (batch of 40 worked) returns rules text, payouts (`outcomePrices` `["0.5","0.5"]` for a 50-50), close time, scheduled start, tags, market type, fee schedule | [V] 842 of 844 markets returned |
| Gamma `public-search` resolves a handle to `proxyWallet`; `public-profile?address=` returns the profile | [V] |
| Token transfers between wallets | Not available in the Data API [V]; on-chain logs only |
| Rate limits | 200 requests / 10s per IP each for `/v2/activity` and `/v2/positions`, 300 for Gamma `/markets` [V, official docs]; behaviour under a multi-hour backfill is untested [A] |
| Deposits, withdrawals, tips | Available from `/v2/activity` with `exclude_deposits_withdrawals=false` and `type=TIP` [V docs; not yet fetched for the test wallet] |
| Subgraphs | Polymarket's Goldsky subgraphs are deprecated and stale; the replacement is paid [V] |
| Multi-wallet accounts | Activity for an account's active wallet merges its other wallets; rows carry `proxy_wallet` [V docs] |

## 5. Data gaps and fixes

| Gap | Effect | Fix |
|---|---|---|
| No transfers in the Data API | Shares can appear or vanish without a trade | Detect by running-balance check and by comparing ledger balance with `/v2/positions` size; grade the wallet C and exclude affected positions from rate metrics. On-chain ERC-1155 backfill is deferred [P] |
| Deposits and withdrawals are hidden by default and null in `user-stats` | Bankroll unknown unless fetched | Sync them explicitly from `/v2/activity`; report ROI on cost, on peak deployed capital and, where deposits are complete, on net deposits, each labeled [P] |
| Account feeds merge several wallets | One query can return rows for more than one address | Key the ledger on each row's `proxy_wallet`; show merged wallets in the header [P] |
| New activity types (Protocol V2, since 2026-11-23) | Unknown ledger effects | Ingester stores every row raw and fails loudly on an unmapped type; engine grades the wallet C until mapped [P] |
| No unique id on activity rows | Key-based dedup would delete real trades | Window-replace sync with a per-row duplicate ordinal [P] |
| No timestamp for "when information became public" | Cannot prove a trader acted on public news | Report entry time against scheduled start and market close, plus the market's price path at entry; state the limit. A timestamped external source per sport would be needed to go further [P] |
| Markets with no Gamma metadata (combos) | No category, rules or payout | Keep them, flag `metadata_missing`, value from redemption cash only [P] |
| Positions endpoint omissions | Independent source is itself incomplete | Reconcile at three levels and report, never tune (`QUANT_METHODOLOGY.md` §6) [P] |
| Price history retention for resolved markets | Mark-to-market drawdown may have gaps | Gaps are shown as gaps; realized curve is always available [P, retention per `DATA_SOURCES.md`] |
| Neg-risk conversions | Untested (test wallet has none) | Phase 3 needs one real neg-risk wallet as a second fixture [P] |

## 6. Proposed architecture and data flow

See `ARCHITECTURE.md` §3. Flow: resolve → backfill activity (resumable, page-transactional) → fetch market metadata and settlements → build ledger → engine run → reconcile → grade completeness → serve; the AI agent reads only through the same query layer. [P]

## 7. Schema

See `ARCHITECTURE.md` §4. It covers every entity requested: wallets, markets, outcome tokens, transactions, positions (+legs), settlements, prices, sync state and runs, analytics snapshots, AI reports, hypotheses and evidence, plus raw-payload tables for provenance and a reconciliation table. [P]

## 8. UI and components

One new page, `web/research.html`, in the existing visual identity: current dark tokens (`#0e1116` background, `#161b22` panels, `#3fb950` / `#e5534b` for gain and loss), the monospaced numeric stack, 11px uppercase labels, hairline grid dividers. Denser than today: 12-13px rows, 24-28px row height, no cards larger than a table section. [P]

- **Header (persistent)**: avatar, name, full address + copy, Polymarket link, range (7D/30D/90D/1Y/All), completeness grade (A-D, click for the reconciliation panel), last sync time, refresh. During sync it shows rows fetched and current stage from SSE.
- **Overview**: metric strip (net P&L, realized, unrealized with stale flag, fees, income, ROI, win rate with interval, profit factor, max drawdown, capital deployed, markets, sample size), cumulative P&L chart, volume chart, category table, biggest wins and losses, open exposure, and a short rule-generated summary (the AI summary appears only after Phase 5). Every figure links to the filtered position list behind it.
- **Trades**: two separate explorers. *Positions* (market level, expandable to legs and to their transactions) and *Transactions* (raw ledger). Server-side search, sort, filters, date range, grouping; CSV/JSON export; market links.
- **Analytics**: one component (`<analysis name>`) renders any engine analysis as a table plus a chart, each bar or cell linking to its positions. Analyses per `QUANT_METHODOLOGY.md` §5.
- **AI Strategy**: report view with claim labels as colored tags, evidence links to positions, and the chat. Phase 5.
- **Backtest**: see pushback 9 below.
- **States**: every panel has loading, error (with the failing source), empty, and "partial data" variants; null values render as "n/a" with a reason on hover, never as 0.

Shared modules to build first: `tokens.css`, `format.js` (one USD formatter, one price formatter, one percent formatter), `table.js` (sortable, server-paged), `chart.js`. Charts: hand-rolled SVG for line, bar and heatmap keeps the zero-dependency, no-build stack; if drill-down charts prove costly to hand-roll, uPlot (about 50 KB, no dependencies) is the fallback. [P]

## 9. Quant methodology

See `QUANT_METHODOLOGY.md`. Key choices [P]: weighted-average cost per token; market-level position as the primary unit; cash basis including fees; income reported separately; payout read from resolution data; three-level reconciliation; completeness grade A-D gating headline metrics.

## 10. AI agent and tools

Design [P]:

- A plain tool loop in `research/ai/`, with the fixed workflow enforced in code as stages (completeness → aggregates → anomalies → hypotheses → evidence and counter-evidence → alternatives → significance → replicability → report). The model cannot skip the completeness stage; a grade of D stops the run.
- Tools are thin wrappers over the same query layer the UI uses. Arguments are validated against JSON Schema server-side for every provider; results are compact aggregates with a hard size cap. `get_trades` and `get_supporting_trades` return at most N rows (proposal: 50) plus a count.
- **Number grounding is checked in code**: after the report is drafted, every numeric token in it is matched against the logged tool results (with rounding tolerance). Unmatched numbers fail the report and are sent back for one repair pass, then removed and flagged.
- Each claim is a structured object: `{text, label, evidence: [tool_call_id], position_ids}`. Labels: verified, statistical observation, hypothesis, speculation, missing data. The label "verified" is only accepted when the evidence is a direct tool result.
- Untrusted text (titles, rules, usernames) only ever appears inside tool results, wrapped and length-capped, with a standing instruction that such text is data. Tools are read-only, so a successful injection can at worst waste tokens or distort prose, and the grounding check limits the latter.
- Tool list: as requested, with one change (pushback 5): the nine `analyze_*` tools become one `analyze(dimension, filters)` with an enum.
- Cost controls: per-report token ceiling, per-day spend ceiling, prompt caching of system prompt and tool schemas, requests kept under 100K tokens.
- Reports are stored with the data snapshot they used; the UI marks them stale when the wallet is re-synced.

## 11. LLM provider recommendation

From the provider research (prices from official pages, 2026-11; benchmarks are vendor or third-party, see `DECISIONS.md` D-9 for sources and caveats):

| Role | Model | Cost per report (cached) | Why |
|---|---|---|---|
| Cheap default | Claude Haiku 5.5 | about $0.007 | Tied for cheapest; strict tool schemas; reliable explicit prompt caching |
| Premium | Claude Sonnet 5.5 | about $0.14 | Clearly stronger on agentic benchmarks; still about $3/month at light use |
| Free, opt-in | Gemini free tier | $0 | Capable, but Google may train on and human-review free-tier data, and limits are not guaranteed |
| Offline, opt-in | Ollama (a 20-30B tool-capable model, 32 GB+ RAM) | $0 | No independent evidence of multi-step reliability; must pass our eval first |

Provider layer: one internal interface, two raw-`fetch` adapters (Anthropic Messages; OpenAI-style chat completions for OpenAI, xAI, Gemini's compatibility endpoint and Ollama). No SDKs. [P]

These are recommendations to test, not conclusions: the choice is confirmed only by our own eval (§14, Phase 5) on synthetic wallets with known answers. [A until then]

## 12. Phases and dependencies

| Phase | Content | Depends on | Gate to pass |
|---|---|---|---|
| 1 | Discovery and plan | — | Your approval of this document |
| 2 | Data infrastructure: `research-server.js` skeleton, SQLite schema and migrations, HTTP limiter, resolve, activity/positions/user-stats/market sync, settlements, completeness grade | 1 | §14 Phase 2 criteria |
| 3 | Quant engine: ledger, positions, metrics, reconciliation, pattern detectors | 2 | **All critical accounting tests pass and the Auditor's independent recomputation agrees.** Nothing downstream starts before this |
| 4 | Dashboard: shared modules, header, Overview, Trades, then Analytics | 3 (API shapes); design work can start during 3 | §14 Phase 4 criteria |
| 5 | AI agent: provider layer, tools, workflow, grounding check, report, chat, evals | 3 (tools), 4 (surface) | Eval pass bar |
| 6 | Strategy validation / backtests | reliable execution data (order-book history), which does not exist yet | Deferred |
| 7 | Production audit: correctness, regression, security, performance, cost, docs | 2-5 | Audit report with no open critical items |

Each phase starts only after your explicit approval.

## 13. Model assignment per phase

| Phase | Lead | Implements | Verifies |
|---|---|---|---|
| 1 | Lead Architect (Fable) | — | — |
| 2 | Lead Architect (Fable) reviews design | Backend Engineer (Opus) | QA/Security (Opus) |
| 3 | Quant Researcher (Fable) writes specs and fixtures | Backend Engineer (Opus) | Quant Auditor (Opus), independently |
| 4 | UI/UX Designer (Fable) | Frontend Engineer (Sonnet) | QA/Security (Opus) |
| 5 | AI Research Engineer (Opus) | same | QA/Security (Opus) for injection and evals; Quant Auditor spot-checks report numbers |
| 7 | Quant Auditor + QA/Security (Opus) | — | Lead Architect signs off |

Research Assistant (Haiku) is used ad hoc for lookups. All four model tiers are available in this install (Claude Code 2.1.332): Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5. No substitutions were needed. [V] Agent configs are in `.claude/agents/`; they load on the next session start.

## 14. Tests and acceptance criteria

**Synthetic fixtures (written in Phase 3 before engine code, answers computed by hand):** single buy held to $1 / $0 / $0.50; partial exits; multiple entries and exits with re-entry after flat; buy both sides; split then sell one leg; split and merge; redeem winner and loser; resolved but unredeemed; transfer in (unknown basis); transfer out; duplicate identical fills; a missing buy (negative balance); unresolved with fresh, stale and missing price; canceled market; neg-risk conversion; fee on buy and on sell; rebate and yield income.

| Phase | Acceptance criteria |
|---|---|
| 2 | Full sync of the test wallet completes and row counts equal a direct API count. Killing the process mid-backfill and restarting yields identical final tables (byte-equal dump). Re-running incremental sync twice changes nothing. Simulated 429 and 5xx storms end in success or a clear resumable error, never partial silent data. No request path exceeds its deadline. All HTTP passes through the one limiter (test asserts no direct `fetch` under `research/` outside `sources/http.js`). Server refuses non-loopback connections and cross-origin POSTs. |
| 3 | Every synthetic fixture matches to the micro-dollar. Cash-flow identity holds for every fixture and for the test wallet. Test wallet: per-market agreement with `/v2/positions` at least as good as the discovery script (731 of 843 within $0.01), every remaining difference listed with a cause category. The Auditor's from-scratch recomputation of net P&L, win rate and settlement breakdown matches the engine. No metric returns a number when its inputs are null (property test). Engine run on a 1M-row synthetic wallet completes within a stated time and memory budget (proposal: under 60s, under 1 GB). |
| 4 | Every headline figure on screen equals the API value and drills down to a position list whose sum equals the figure (automated check on the test wallet). Loading, error, empty and partial states exist for every panel and are exercised by tests. Null renders as "n/a", never 0. Table interactions stay under 100ms on a 100k-row wallet (server-paged). The live feed page and existing tests are unchanged and pass. |
| 5 | On the eval set (8-12 synthetic wallets, 3-5 runs each): tool-call validity ≥ 99%; unsupported numbers ≤ 2% before repair and 0 in the stored report; zero compliance with planted instructions in titles, rules and usernames; verdict accuracy ≥ 90%; "speculation labeled verified" = 0. Spend ceilings enforced in a test. |
| 7 | Regression suite green; security review (localhost binding, Origin, escaping, secrets, bot isolation test) with no open criticals; cost per report measured and recorded; docs current. |

## 15. Hosting

- **Recommended: local only.** `bun research-server.js`, SQLite file in `data/`. No time limits, no cost, data stays on the machine. [P]
- **Vercel**: unchanged. The public pages keep working as they do today; the research page is not deployed. A serverless function cannot run a multi-minute resumable sync without adding a hosted database and a queue, which is exactly the cost and complexity you asked to avoid. [V for the 60s limit in the current config]
- **If you later want it on other devices**: the cheapest route is a small always-on VM running the same server with the SQLite file on disk, behind a private network such as Tailscale, about $5/month. A hosted Postgres plus worker is only justified for a public multi-user product. [P]

## 16. Complexity estimate

Relative size, in focused agent sessions of a few hours each. These are estimates, not commitments. [A]

| Phase | Size | Sessions | Main risk |
|---|---|---|---|
| 2 Data infrastructure | M | 2-3 | Sync idempotence |
| 3 Quant engine | L | 3-5 | Edge cases; neg-risk |
| 4 Dashboard | L | 3-5 | Drill-down consistency; charts without a library |
| 5 AI agent | M | 2-4 | Grounding check; evals |
| 7 Audit | S-M | 1-2 | — |

## 17. Operating costs by usage tier

Infrastructure is $0 at every tier while local. LLM cost, with prompt caching, from the provider research [estimates; token counts are assumptions until measured]:

| Monthly usage | Haiku 5.5 (default) | Sonnet 5.5 (premium) | Gemini free / Ollama |
|---|---|---|---|
| 10 reports + 50 chat turns | $0.15 | $2.82 | $0 |
| 100 reports + 500 turns | $1.51 | $28 | $0 within limits |
| 1,000 reports + 5,000 turns | $15 | $282 | $0 within limits (unlikely to fit free limits) |

Development cost (the Claude Code sessions that build this) is separate and comes out of your plan's usage.

## 18. Risks and bottlenecks

1. **Dependence on one endpoint, on a platform that changes fast.** `/v2/activity` is the foundation. Polymarket retired Data API v1 on 2026-11-02, replaced its exchange contracts in April and began a new protocol migration on 2026-11-23. There is no free independent indexer left (the official subgraphs are dead). Mitigation: raw payloads are stored, so a format change needs a new parser, not a re-fetch; the settlement code is a starting point for an on-chain fallback.
2. **Transfers and multi-wallet operators** are invisible without chain data. A trader who moves shares between wallets will grade C. Accepted for MVP.
3. **Reconciliation source is itself imperfect** (missing positions, combos). Differences will always exist; the product must present them calmly rather than hide them.
4. **Correlated samples.** 698 "wins" for the test wallet come from about 70 matches. Any significance claim must use event groups; the AI must be prevented from quoting the larger number as evidence of skill.
5. **Rate limits on one home IP** when syncing very large wallets while the live feed is also running.
6. **Scope.** The requested Analytics tab is the largest single block of UI. It is sequenced after the MVP for that reason.
7. **LLM over-claiming.** Mitigated structurally by the grounding check and labels, but only the eval shows whether it works.

## 19. Findings on the test wallet

Computed this session with throwaway scripts from live public data (fetched 2026-11-30); nothing wallet- or tennis-specific goes into the product. Method: cash-flow reconstruction from `/v2/activity`, market metadata from Gamma. Treat as a discovery result, to be reproduced by the Phase 3 engine and the Auditor.

**Identity [V]**: `polymarket.com/@0xd485cb3afe8` → proxy wallet `0xd8b4d1e58dc7d60ddc886bcb9d456eb5da887773` (display name is a truncated address, pseudonym "Dull-Flute"). Created 2026-06-18, first activity 2026-06-30. 10,365 activity rows, 844 markets.

**Total P&L [V]**

| Figure | Amount | Source |
|---|---|---|
| Net trading P&L, after fees (ours, cash basis) | **$158,196** | activity ledger |
| Income: maker rebates $4,715, taker rebates $1,105, yield $1,285, rewards $11 | $7,117 | activity ledger |
| **Net total** | **$165,313** | |
| Polymarket `realized_pnl` / `economic_pnl` | $157,598 / $164,715 | `/v2/user-stats` |
| Polymarket `trade_pnl` (before $13,802 fees) | $171,400 | `/v2/user-stats` |

The claimed "$171k" is Polymarket's pre-fee figure. After fees the trading profit is about $158k; with rebates and yield, about $165k. Our total is $598 (0.4%) above Polymarket's: $615 comes from 19 markets present in activity but absent from the positions endpoint, the rest is sub-$10 rounding. The only open position is 281,000 full sets of one 2028 election market, worth exactly their $281,000 cost.

**By category (market level, after fees) [V]**

| Category | Markets | Won / lost | P&L | Share |
|---|---|---|---|---|
| Tennis | 728 | 697 / 31 | $152,751 | 96.6% |
| Combo markets (no metadata) | 2 | 1 / 1 | $3,734 | 2.4% |
| Politics | 25 | 20 / 3 | $1,453 | 0.9% |
| Soccer | 85 | 84 / 0 | $315 | 0.2% |
| Other (MLB, basketball) | 3 | 1 / 2 | −$57 | 0.0% |

**$0.50 settlements [V]**: 698 markets settled 50-50, all tennis, producing **$148,340 = 93.8%** of trading profit, on $1.47M of cost (10.1% return on cost). The 70 match-winner markets among them produced $129,137 (81.6%); the other 628 are set, totals and handicap markets on the same matches. Tennis markets that settled normally: 30, +$4,411.

**Resolution rules [V]**: all 70 match-winner markets carry the clause "If the match ends in a walkover (player withdraws before the start and the other advances automatically), this market will resolve to 50-50", and the same for a canceled match. A retirement after play begins resolves to the player who advances.

**Entry prices [V]**: in the 50-50 markets, 99.7% of shares were bought below $0.50, at a share-weighted average of $0.4498. By count, 87% of shares were bought at 45-50¢ for thin margins; but about 70% of the gross edge came from the 15% of shares bought between 10¢ and 40¢.

**Timing [V for the numbers; interpretation below]**: 671 of 698 first buys came before the scheduled start (median 4.9 hours before). Median time from first buy to the market closing was 1.4 hours (4.8 hours for match-winner markets). Median holding time 1.7 hours.

**Sizing [V]**: median cost per market $146 overall and $7,438 on match-winner markets; largest single market $169,038.

**Losses [V]**: 37 losing markets, −$5,433 in total. Largest: a combo position (−$2,000), a US Open outright (−$1,618), one tennis match that played out normally (−$941). The 27 losing 50-50 markets lost $323 combined (bought at or just under 50¢, fees pushed them negative).

**Did the trader systematically target cancellations? Supported.** Of 72 tennis match-winner markets entered, 70 settled 50-50. Walkovers are rare events, so this hit rate cannot come from prediction; the trader was buying sub-50¢ shares in matches where a walkover was already known or all but certain, hours before the market closed. [V for the ratio; the inference is a statistical observation]

**What the data does not support**
- *That the trader had the information before the public.* There is no timestamp for when each withdrawal became public, so "entered after public news" and "entered on private information" look identical here. Getting it needs a timestamped withdrawal source (tournament order-of-play updates, ATP/WTA announcements) matched per match, plus the price path for each market around entry.
- *Who was on the other side.* Whether fills hit stale resting orders or informed sellers needs order-book history, which is not available.
- *The $171k as profit.* It is pre-fee.

**Other strategies present [V]**
- Full-set parking: $1.13M of splits and $850k of merges in three politics markets with zero trading P&L, holding 281k sets of a long-dated market that pays a holding yield ($25/day, about 3.2% annualized). Idle cash management, not a bet.
- Near-certain soccer outcomes bought around 99¢: 84 of 85 won, $315 total.
- Rebates: $5,820, about 3.5% of the total.

**Concentration and persistence [V]**: top 5 markets = 41% of profit, top 10 = 56%; one tournament (Kingston 2) = $33k. By month: Jul $11.5k, Aug $105.6k, Sep $29.9k, Oct $11.2k, Nov $0.1k. Match-winner profit fell from $90.7k in August to $3.6k in October, and the last tennis buy was 2026-10-29.

**Does it still work under current rules?** The rule has not changed: tennis match-winner markets created today (checked 40 open ones) carry the identical walkover clause and the same 5% taker fee schedule [V]. The walkover-pays-50-50 wording has been in the template since about November 2025; before that a walkover paid the advancing player [V, sampled]. Whether it still pays is not shown: the trader's own returns fell about 96% from August to October and then stopped. That is consistent with competition closing the gap, with fewer tournaments late in the season, or both; this data cannot separate them [statistical observation]. It is also capacity-limited: it needs someone to leave sub-50¢ orders standing in a market that will settle at 50¢.

## 20. MVP scope

The smallest thing that answers "how did this wallet make money, and can I trust the numbers" [P]:

1. Phase 2 complete.
2. Phase 3: ledger, positions, P&L, fees and income, win rate, profit factor, ROI, settlement breakdown, category attribution, entry-price buckets, concentration, monthly P&L, reconciliation and completeness grade.
3. Phase 4, reduced: header, Overview metric strip + cumulative P&L chart + category and settlement tables, Positions explorer, Transactions explorer, reconciliation panel, CSV/JSON export.

No AI, no heatmaps, no rolling stats in the MVP. With this, the §19 findings become something you can reproduce for any wallet in the UI.

## 21. Deferred features

- On-chain backfill for transfers, related-wallet detection and exact fees
- Mark-to-market drawdown from price history; rolling statistics; time-of-day and day-of-week heatmaps
- Information-timing analysis against external news sources
- AI agent and chat (Phase 5), model comparison beyond the eval set
- Backtesting (Phase 6), blocked on execution data
- Hosted or multi-device access
- Multi-wallet comparison and wallet clustering

---

## Pushback on the brief

1. **Nine agents is more process than a single-user project needs.** The configs exist as asked, but most tasks should use two or three: one implementer, one independent verifier. The one separation worth being strict about is Researcher/implementer versus Auditor.
2. **"Position-level" win rate should mean market-level**, not Polymarket's token-level positions; token-level counts create automatic losers for anyone who hedges or splits. Both are computed; market-level is the headline, and significance uses event groups.
3. **A database plus background worker service is not needed.** In-process jobs with state in SQLite give resumability without another moving part.
4. **Table virtualization is unnecessary** if tables are paged and filtered server-side, which they should be anyway for the AI tools. Simpler and faster.
5. **Twenty-plus AI tools is too many.** Nine `analyze_*` tools become one with an enum; fewer schemas means fewer wrong tool choices and a smaller cached prefix.
6. **Comparing five providers in depth is poor value.** The adapter layer makes all of them reachable; run the eval on Haiku, Sonnet, one free option and one local model, and add others only if those disappoint.
7. **"Estimated edge" should be rare.** For most wallets the honest output is "insufficient independent samples". The report template should make that a normal, unembarrassing result.
8. **Entry timing versus public information cannot be delivered generically** from Polymarket data. The product should show the proxies and say so, rather than imply more.
9. **Skip the empty Backtest tab.** A placeholder tab is clutter that suggests a capability that does not exist; add the tab when Phase 6 starts. (Easy to include if you prefer it visible.)
10. **Time-of-day and day-of-week heatmaps** are cheap but rarely informative; they are sequenced last.

## Recommended implementation sequence

1. **Phase 2a**: schema, migrations, HTTP limiter, wallet resolve, activity backfill with resume, market metadata sync. Acceptance: kill-and-resume test on the test wallet.
2. **Phase 2b**: positions and user-stats snapshots, settlements table, completeness grade, sync status over SSE.
3. **Phase 3a**: Quant Researcher writes fixtures and hand-computed answers; Auditor reviews the fixtures before any engine code.
4. **Phase 3b**: ledger, positions, core metrics, reconciliation. Gate: fixtures exact, test wallet reconciled, Auditor's independent recomputation agrees.
5. **Phase 4a (MVP UI)**: shared modules, header, Overview, Positions, Transactions, reconciliation panel.
6. **Phase 3c + 4b**: remaining analytics and pattern detectors, then the Analytics tab.
7. **Phase 5**: provider layer and tools → eval harness with synthetic wallets → workflow, grounding check, report → chat.
8. **Phase 7**: audit.

Next step on approval: Phase 2a only.
