# Engine fixtures (Phase 3a)

Synthetic histories with expected results computed by hand, written before any engine code. The rules they encode are in `docs/QUANT_METHODOLOGY.md` (referred to as "spec §n" below). If a fixture and the spec disagree, report it; do not pick one.

Nothing here is real data. Ids are short and invented; the engine must treat every id as opaque text.

## How the expected values were produced

Each `working` array is the hand derivation, step by step, in the order the rows are applied. Individual multiplications, divisions and square roots were checked with a calculator. Every floor division is written as `a = b × q + r` so it can be checked by multiplying back. No program that replays a ledger was used to produce an expected value. A lint script (kept outside the repo) parsed every file and re-checked, from the expected values alone: identities (I1) and (I2) of spec §6.1, that each `cash_net_micro` and `gross_cost_micro` equals the signed sum of the input rows' cash, that market figures are the sums of their tokens', that wallet totals are the sums of their markets', and the ratio fields against their own numerators and denominators. It does not replay balances or cost, so it cannot confirm a cost-basis step; those rest on the hand working and are what the Quant Auditor should recompute.

## File format

```
{
  "name": "...",
  "description": "...",
  "covers": ["which scenario of IMPLEMENTATION_PLAN §14 or which spec rule"],
  "input": { ... },
  "working": ["step", "step", ...],
  "expected": { "tokens": {...}, "markets": {...}, "wallet": {...}, "identity": {...} }
}
```

### Units

Every money value is an integer number of micro-USD and every share value an integer number of micro-shares (`100000000` = 100 shares or $100). Keys end in `_micro`. In `working`, `$40` means 40,000,000 micro-USD and `100 sh` means 100,000,000 micro-shares; numbers written with thousands separators are micro units.

### `input`

| Key | Shape |
|---|---|
| `wallet` | The address the engine runs for |
| `as_of` | Unix seconds; used only for price staleness. `1796126400` (2026-12-01 12:00 UTC) unless a fixture says otherwise |
| `activity` | Rows shaped like `raw_activity`: `seq, ts, type, side, condition_id, token_id, outcome_index, size_micro, usdc_size_micro, price`. Optional `stream` (default `"activity"`), `dup_ordinal` (default 0), `proxy_wallet` and `query_wallet` (default `input.wallet`). `null` is SQL NULL. Rows are listed in ledger order |
| `markets` | Rows shaped like `markets`: `condition_id, metadata_status, closed, final, neg_risk, outcome_prices_json, fetched_at`. `outcome_prices_json` is a JSON string exactly as the column stores it. On settled markets it holds Gamma's payouts, as in real data; the engine must not read it as a price or as a payout (spec §2.4, §3.5) |
| `outcome_tokens` | `token_id, condition_id, outcome_index` |
| `settlements` | `condition_id, status, kind, payouts_json, tokens_payouts_json, closed_at` (the two JSON columns as strings) |
| `positions_snapshot` | `null` (no snapshot: the balance check is `not_evaluated`), or `{ "rows": [{list, token_id, condition_id, current_size_micro, realized_pnl_micro}] }` |
| `user_stats` | `null`, except in `44`, where it is the `/v2/user-stats` `data` object reduced to the field used. The full reconciliation is exercised on the real wallet |

`price` on a row is used only for the fee estimate. Unless a fixture is about fees, prices are chosen so that `size × price = usdc_size` and the fee estimate is 0.

### `expected`

The engine's output must contain every key listed under `expected` with the same value (a subset match: the engine may output more).

- Integers must match exactly.
- `null` must be `null`, not 0 and not absent.
- `flags` arrays are compared as sets.
- Floats occur only in the ratio fields (`rate`, `wilson_low`, `wilson_high`, `value`, `top*_share`, `hhi_cost`) and must match within an absolute tolerance of `1e-9`. Each has its integer numerator and denominator next to it.

`tokens`: keyed by token id; only tokens with at least one ledger entry. Fields: `shares_micro`, `cost_micro`, `realized_pnl_micro`, `unexplained_shares_micro`, `unknown_basis_proceeds_micro`, `flags` (spec §3.2).

`markets`: keyed by condition id. Fields as in spec §4.1, plus `cash_known_micro` / `n_null_cash` where cash is unknown, `full_set_value_micro` where full sets are held, `fees_estimated_micro` where a fixture is about fees, and `episodes` where given: `[{opened_ts, closed_ts, ended_by, gross_cost_micro, realized_pnl_micro, unredeemed_pnl_micro}]`.

`wallet`: the totals of spec §5.2 and, in the `w*` fixtures, the metric set of spec §5.3 and §5.4:

```
win_rate:              { wins, losses, breakeven, n_excluded, n_open, n_payout_unknown, rate, wilson_low, wilson_high }
profit_factor:         { gross_win_micro, gross_loss_micro, value, reason }
roi:                   { on_cost: { pnl_micro, cost_micro, value }, on_peak_capital: { pnl_micro, peak_micro, value },
                         on_peak_risk_capital: { pnl_micro, peak_micro, value }, n_unvalued, unvalued_cost_micro }
settlement_breakdown:  { <bucket>: { n, net_pnl_micro, gross_cost_micro, wins, losses, breakeven } }   (all six buckets present; empty ones have null sums)
monthly:               [ { month, realized_pnl_micro, income_micro } ],  monthly_undated_pnl_micro
concentration:         { top1_pnl_micro, top5_pnl_micro, top10_pnl_micro, top20_pnl_micro, top1_share, top5_share, top10_share, top20_share, hhi_cost }
income:                { <TYPE>: { micro, n, n_null } }      (only types that occur)
funding:               { deposits_micro, withdrawals_micro, tips_in_micro, tips_out_micro, net_micro, n_null }
balance_check:         spec §6.4
grade_cap:             "C" | "B" | null
```

`identity`: `{ holds, cash_total_micro, n_rows, n_rows_applied, n_rows_unmapped }` (spec §6.1; `cash_total_micro` is computed from the raw rows of mapped types with known cash, not from the ledger; the row counts are given in `32` and `37` onward).

`reconciliation` (only in `44`): spec §6.2 and §6.3.

## Fixtures

| File | What it pins down |
|---|---|
| `01_single_buy_held_to_1.json` | Buy, market pays $1, token-level REDEEM |
| `02_single_buy_held_to_0.json` | Buy, market pays $0, REDEEM row with $0 cash |
| `03_single_buy_held_to_050.json` | Buy, even split, REDEEM at $0.50 |
| `04_partial_exits.json` | Two partial sells, rest open at a fresh price |
| `05_reentry_two_episodes.json` | Flat, then re-entry: two episodes, one market |
| `06_buy_both_sides.json` | Both outcomes bought: one market result, not a win plus a loss |
| `07_split_then_sell_one_leg.json` | Equal split allocation; net P&L independent of it |
| `08_split_and_merge.json` | Full sets valued at $1 with no price; full sets plus a priced remainder |
| `09_split_merge_three_outcomes_rounding.json` | Three outcomes, cash not divisible by three |
| `10_redeem_winner_and_loser.json` | Winner and loser redeemed as two token-level rows |
| `11_redeem_market_level.json` | Market-level REDEEM where `size` is cash |
| `12_redeem_index_only.json` | REDEEM with an outcome index and no token |
| `13_resolved_unredeemed_loser.json` | The hidden loss: settled at $0, never redeemed |
| `14_resolved_unredeemed_winner_split.json` | Settled at $0.50, never redeemed |
| `15_transfer_in_sold.json` | Shares sold that were never acquired |
| `16_transfer_in_redeemed.json` | Redemption larger than the balance: covered and uncovered parts |
| `17_missing_buy.json` | Sell exceeds balance; balance stays at 0; a later buy does not offset it |
| `18_transfer_out_snapshot.json` | Ledger balance against the positions snapshot: mismatch, tolerance, worthless residual |
| `19_duplicate_identical_fills.json` | Three identical rows all count |
| `20_unresolved_fresh_price.json` | Open position, fresh price |
| `21_unresolved_stale_price.json` | Stale price, and the boundary at exactly one hour |
| `22_unresolved_missing_price.json` | No price and no metadata: null, never 0 |
| `23_canceled_even_split.json` | Canceled market: both sides held, paid $0.50 each |
| `24_settlement_conflict_and_missing.json` | `conflict`, and a final market with no settlement row |
| `25_settlement_unconfirmed.json` | `unconfirmed`: held, exited before, and redeemed |
| `26_fee_on_buy_and_sell.json` | Cash-basis fees and the fee estimate |
| `27_income_rebate_yield.json` | Income lines, one row with NULL cash |
| `28_funding_excluded.json` | Deposits, withdrawals and tips are not P&L |
| `29_null_size_on_trade.json` | NULL `size` |
| `30_null_usdc_on_trade.json` | NULL `usdc_size`, next to a clean market |
| `31_rounding_three_buys_three_sells.json` | Awkward quantities; zero residual cost at flat |
| `32_unmapped_types_conversion.json` | CONVERSION and another unmapped type: flagged, nothing guessed |
| `33_redeem_inventory_mismatch.json` | Market-level REDEEM whose cash the held shares do not explain |
| `34_buy_after_redeem_unredeemed.json` | A fill after the redemption becomes unredeemed inventory |
| `35_redeem_floor_half_micro.json` | Odd micro-share at $0.50: the payout is floored |
| `36_redeem_cash_mismatch_token_level.json` | Token-level REDEEM cash differs from the payout: flagged, cash booked |
| `37_floor_partly_open.json` | Positions that end partly open: floor in `cost_out`; a stored average price (rounded or truncated) gives other numbers |
| `38_p_cov_floor.json` | Floor in the covered share of proceeds when a sell exceeds the balance |
| `39_breakeven_boundaries.json` | Net P&L of exactly +10,000, −10,000, +9,999, −9,999 micro |
| `40_zero_share_rows.json` | Rows with zero shares and non-zero cash: `unallocated_cash`, excluded; zero shares and zero cash: nothing |
| `41_redeem_nothing_held.json` | REDEEM without a token when nothing is held (market-level and index-only); index-only REDEEM on a $0.50 payout |
| `42_null_usdc_uncovered.json` | NULL cash on a sell that exceeds the balance: unknown-basis proceeds are null |
| `43_roi_peak_capital_bases.json` | Peak capital against peak risk capital; parked full sets; unvalued markets in neither side |
| `44_reconciliation_decomposition.json` | Total difference against Polymarket split by cause; what the 1% check applies to |
| `45_dust_carried.json` | Dust left after selling out does not decide the settlement bucket; the 1% boundary |
| `46_balance_check_edges.json` | Snapshot truncation (0 to 99), a token in two lists, a position with no activity, conflicting lists |
| `47_reconciliation_not_comparable.json` | Third pass: conflicting snapshot tokens get their own term; a no-metadata market gets its own line; offsetting errors fail the gross comparable-market check |
| `48_zero_share_null_cash_and_noop.json` | Third pass: zero shares with NULL cash; a market whose only row is a zero-share, zero-cash no-op does not exist |
| `49_monthly_zero_realization.json` | Third pass: a realization of exactly 0 still creates its month |
| `50_reconciliation_no_markets_row.json` | Fourth pass: a market with no `markets` row counts as no-metadata in the split; gross difference as a share of cost; `not_comparable` before match in the balance check |
| `51_peak_walk_per_row_full_set_null.json` | Added after the blind recomputation: the peak walk is per activity row; `full_set_value_micro` null unless open; `grade_reasons` |
| `52_blind_check_readings.json` | Payout vectors that cannot be used, unindexed and foreign tokens, CONVERSION without an id, NULL snapshot size |
| `53_net_pnl_complete_rows_outside.json` | A row outside every wallet makes the headline incomplete |
| `w1_mixed_wallet.json` | Six markets over four months: every 3b metric |
| `w2_no_losses_wallet.json` | Profit factor with no losses is null; Wilson at 3 of 3 |
| `w3_exclusions_wallet.json` | Excluded, unvalued and null inputs in the aggregates |

Neg-risk conversion has no positive fixture and cannot have one: a real CONVERSION row names the event, not the positions converted, and the shares received have no row at all (spec §10). `32` uses the real row shape and asserts "nothing booked, the event's markets excluded, capped at C". The DIRECTIONAL_SPLIT row in `32` still carries placeholder fields.

## Second pass (after the Quant Auditor's review)

The Auditor replayed the first 39 fixtures from the spec and agreed with all of them, then showed that several wrong implementations also passed. Changes:

- `37` to `46` are new. `32` was rewritten (real CONVERSION shape, event-scoped exclusion, unmapped cash).
- **Empty sums are null.** In every first-pass fixture, wallet aggregates with no non-null input changed from `0` to `null` (spec §1 principle 2, D-42): for example `income_micro` where there is no income row, `unrealized_pnl_micro` where no market is open, all P&L totals where no market is eligible, the sums of empty settlement buckets. This was a mechanical edit of literal zeros decided by the counts already in each file (a one-off script, outside the repo); no value was recomputed. Per-market and per-token fields are not aggregates and keep their zeros.
- `w1`, `w2`, `w3` gained `roi.on_peak_risk_capital`, `roi.n_unvalued` and `roi.unvalued_cost_micro`; `w3`'s peak walk now covers valued markets only (same peak).
- `31`'s description no longer claims to pin the rounding of partial sells; `18` uses the one-sided balance test.

Third pass: `47` to `49` are new and only `44` was edited among the existing files (its `reconciliation.totals` now has the six-term shape of spec §6.3: `engine_only_no_metadata`, `not_comparable`, `conflicting_tokens`, `markets[]` lists, gross figures, and `comparable_market_check` in place of `check`).

New or changed output keys used by these fixtures: market `unallocated_cash_micro`, `carried_cost_micro`; wallet `unmapped_cash_abs_micro`, `unmapped_cash_n_null`; `identity.n_rows`, `n_rows_applied`, `n_rows_unmapped`; `balance_check.n_snapshot_conflict`; `reconciliation.per_market` and `reconciliation.totals` (spec §6.2, §6.3). New input keys: `markets[].neg_risk_market_id` (default `null`), and `user_stats` as `{ "all_time_pnl": { "realized_pnl": <decimal> } }` shaped like the real payload.

## Phase 3c (`3c/`)

The 3c fixtures are in the subdirectory `3c/`, because `research/test/engine-helpers.js` loads every `.json` file directly in this directory and the 3b engine does not produce `analytics` yet. `readdirSync` there is not recursive, so they are not picked up; the engineer adds a loader for `3c/` with the code. Rules: spec §5.5.

- Same format and matching rules as above, with all expected output under the new key `expected.analytics`. Additional float fields: `roi`, `roi_on_cost`, `share`, `share_of_markets`, `share_of_cost`, `share_of_cost_ex_parking`, `share_of_buy_cash`. `hits`, `markets`, `by_window`, `suppressed` and `windows` are ordered lists. `expected.error` (in `106`, `107`) means `runEngine` throws an Error whose message starts with that text. `expected.presented` is matched (subset, same rules; `withheld` is an exact ordered list) against `presentAnalytics(output.analytics)`; `expected.presented_identical` says whether that result without `withheld` is deep-equal to the input. The input must not be changed, and every path in `withheld` must be null in the result.
- New optional input keys: `markets[].tags_json`, `event_id`, `market_type` (default `null`), `category_map` `{version, rules: [{slug, category}]}` (default: the table of spec §5.5.3) and `analytics_params` (default: spec §5.5.1; keys not given keep their default). The fixtures above this section give none of them and stay valid.
- `covers` names, with `kills:`, the wrong implementations that give a different asserted number.
- How the values were produced: typed by hand from the `working` text; a script only laid out the JSON and evaluated the ratios (and the Wilson bounds) from the typed integers. A scratch prototype by the same author agrees with all of them (one count in `c2` was wrong in the first hand version and was corrected from the rule) and its mutants were run (fourth pass: 172 of the rules, 170 die, the two survivors being equivalent (the second: a snapshot-only market always carries a mismatch flag), and 21 of the display form, all die; third pass: 148 of the rules, 147 die, and 19 of the display form, all die; second pass: 118, 117 die; the survivor, closed instead of eligible markets in `sub_payout_split_buying`, is equivalent, because a known payout implies a closed market). Prototype and fixtures share an author, so this is no substitute for the Quant Auditor's replay.
- Second pass (after the Quant Auditor's blind replay): `88` to `107` are new. Changed values: `span_days` in `c3` and `c4` from 0 to null. Added or renamed keys in existing files: `edge_micro` is `payout_minus_cost_micro`, `n_without_event_id` is `n_without_neg_risk_market_id`, the two ex-parking fields in every detector, `reason` in `rolling_30d` and `best_month`, `lead_time_s` and `by_window` where asserted, and the parameters `min_event_groups_series` and `max_empty_windows_pct` in `69` to `72` and `87`, whose samples are below the new defaults. No other expected number changed. The rules are in spec §5.5 and D-67 to D-72.
- Third pass (after the second blind check): `108` to `126` are new; `80` now has window 7,200 (3,601 is no longer allowed); `101` is now ok (no profit minimum); `104` counts decided groups. Expected values changed by the rules: the shares in `76`, `77`, `79`, `80` and `c1` (over evaluable markets, D-80; `80` also has another window), `101` and `104` (D-75). In `c2` to `c4` only keys changed. Removed keys: `payout_minus_cost*` in the sub-payout detector, P&L in `by_window` and in the late sub-payout record, `n_months_positive_sufficient`. Renamed: `total_cost*` to `evaluable_gross_cost*`, `n_not_valued` to `n_unvalued`, `both_positive` to `both_halves_pnl_above_zero`, `min_event_groups_series` to `min_decided_event_groups`, and the reason names of D-79. No locked-edge value of an earlier fixture changed. The inputs of `69` to `72`, `87`, `98` to `104` changed only in `analytics_params`, except `101` and `104` (rows).
- Fourth pass (after the isolated blind check): `127` to `133` are new, five files are renamed (set purchases and observations), `108` is rewritten, `89` is settled. Renamed keys: `arbitrage` to `observations`, `both_sides` to `set_purchases`, `both_sides_under_one` to `sets_bought_below_one`, `matched_*`, `locked_edge_micro`, `held_sets_micro` and `merged_sets_micro` to `sets_*` and `set_margin_dearest_lots_micro`. The earlier passes' notes above use the old names.
- Not pinned: the order of `groups` and `by_event` beyond a few keys.

| File | What it pins down |
|---|---|
| `3c/60_attribution_category.json` | Category table: rule order, exact slugs, uncategorized kept; sums equal the wallet |
| `3c/61_attribution_type_bucket_month.json` | Market types, all settlement buckets, months, undated |
| `3c/62_event_groups_at_minimum.json` | Group outcome by summed P&L; incomplete groups; interval at the minimum |
| `3c/63_event_groups_below_minimum.json` | Same wallet one below the minimum: interval withheld |
| `3c/64_entry_price_buckets.json` | Entry price of both-sides, split, fee-bearing, free and multi-fill positions; edges |
| `3c/66_holding_period.json` | End at settlement, not at the click; unknown ends; exact weighted quantiles |
| `3c/67_holding_dust_and_zero_cost.json` | Dust carried; weight 0 |
| `3c/68_sizing.json` | Cost distribution; share of capital at entry; `closed_at` boundary |
| `3c/69_persistence.json` | Months, rolling windows, halves, best month at the minimum samples |
| `3c/70_persistence_below_minimum.json` | Same wallet one below: statements withheld, facts kept |
| `3c/71_rolling_span_at_minimum.json` | Span of exactly 60 days; empty windows |
| `3c/72_rolling_span_below_minimum.json` | Span of 59 days |
| `3c/73_drawdown_realized.json` | Same-second events, ties, recovery, undated |
| `3c/74_drawdown_from_zero.json` | Curve starts at 0 |
| `3c/75_detector_near_resolution.json` | 0.95 edge, both sides |
| `3c/76_detector_sub_payout.json` | Strict edge, four outcomes, conflict |
| `3c/77_detector_sets_bought_below_one.json` | Sets, rounding, three outcomes, fees |
| `3c/78_detector_full_set_parking.json` | Split with and without buys and sells |
| `3c/79_detector_late_entry.json` | Window edge, first buy, after the close, unknown close |
| `3c/80_detector_late_entry_window.json` | Same wallet, window 7,200 |
| `3c/81_observation_late_sub_payout_buys.json` | Row-level timing observation |
| `3c/82_observation_neg_risk_not_computed.json` | Counts only |
| `3c/83_capital_and_exposure.json` | Average deployed capital; open cost by category and event |
| `3c/84_win_rate_units.json` | Market, episode, token, group |
| `3c/85_market_level_redeem_zero_size.json` | A REDEEM row of size 0 that burns shares is an event |
| `3c/86_parameters_override.json` | Parameters come from the input |
| `3c/87_rolling_ties_and_zero_windows.json` | Ties, zero against empty windows, edges override |
| `3c/c1_mixed_analytics.json` | Every block on one wallet |
| `3c/c2_null_wallet.json` | No pattern: zero hits, null amounts; default parameters |
| `3c/c3_only_excluded_wallet.json` | Only an excluded market |
| `3c/c4_empty_wallet.json` | No activity |
| `3c/c5_default_category_map.json` | Every rule of the default table and its precedences |
| `3c/88_late_rows_boundaries.json` | Row in the closing second; one-winner market with unknown close; sells counted |
| `3c/89_set_cost_rounding.json` | Rounded up per outcome |
| `3c/90_category_exact_slug.json` | No prefix or substring match |
| `3c/91_sizing_unvalued_deployed.json` | Unvalued capital is not deployed; nulls outside the valued set |
| `3c/92_roi_reason_and_halves.json` | `insufficient_sample` before `no_cost`; a half of 0 |
| `3c/93_first_half_at_minimum.json` | First half exactly at the minimum |
| `3c/94_drawdown_plateau.json` | Plateau peak; recovery after the trough |
| `3c/95_income_stays_out.json` | Income rows; income-only month |
| `3c/96_neg_risk_exclusion_kinds.json` | Exclusion by conversion and by anything |
| `3c/97_windows_list.json` | `windows[]` in full |
| `3c/98_rolling_empty_at_limit.json` | Half the windows empty; groups at the minimum |
| `3c/99_rolling_mostly_empty.json` | One empty window more |
| `3c/100_rolling_too_few_groups.json` | One group short; order of reasons |
| `3c/101_best_month_one_positive.json` | Three trading months, one profitable: ok |
| `3c/102_best_month_thin.json` | Best month is thin |
| `3c/103_best_month_at_minimum.json` | At every minimum |
| `3c/104_best_month_series_below_minimum.json` | One group short over the series |
| `3c/105_market_fields_and_snapshot_only.json` | `event_key`, `n_*_rows`, snapshot-only market |
| `3c/106_invalid_bucket_edges.json` | Refused |
| `3c/107_invalid_category_map.json` | Refused |
| `3c/108_set_margin_dearest_lots.json` | Dearest lots: sells, splits, merges, redemption, late fills, open markets |
| `3c/109_nothing_evaluable.json` | Null shares when nothing can be judged |
| `3c/110_small_rates_and_largest_group.json` | `n_decided`, the flag, largest event group |
| `3c/111_agree_with_invalid_vector.json` | `close_ts` with an unusable vector |
| `3c/112_two_trading_months.json` | One trading month short |
| `3c/113_three_trading_months.json` | Three, one of them a BUY only |
| `3c/114_detector_late_entry_600.json` | Window 600 |
| `3c/115_invalid_late_window.json` | Refused |
| `3c/116_coverage_flags.json` | Excluded and unvalued capital; drawdown coverage |
| `3c/117_no_profitable_month.json` | `not_defined` |
| `3c/118_partial_redeem_still_open.json` | Open after a partial redemption |
| `3c/119_thin_windows.json` | Thin windows counted |
| `3c/120_halves_share_groups.json` | Shared event groups |
| `3c/121_presented_nothing_withheld.json` | Display form identical |
| `3c/122_presented_interval_only.json` | Interval and its tallies |
| `3c/123_presented_everything_withheld.json` | Full list of withheld paths |
| `3c/124_presented_no_data.json` | No data is not withheld |
| `3c/125_drawdown_open_only.json` | `complete` with an open market |
| `3c/126_presented_halves_only.json` | Halves and their ROI |
| `3c/127_set_margin_not_profit.json` | Five histories that read as profit under earlier rules; ordinary ones |
| `3c/128_unattributed_row.json` | Coverage |
| `3c/129_unmapped_row.json` | Coverage |
| `3c/130_row_without_wallet.json` | Coverage |
| `3c/131_excluded_cost_known_or_not.json` | When an excluded market's cost is known |
| `3c/132_unindexed_and_foreign_tokens.json` | Open, no payout, no price |
| `3c/133_presented_one_day.json` | One-day span; largest group |
