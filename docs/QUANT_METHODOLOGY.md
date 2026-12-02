# Quant methodology

Status: **Phase 3 spec** (3a, 2026-12-01). This is the specification the Phase 3b engine is built against. No engine code exists yet. The fixtures in `research/engine/fixtures/` are the executable form of this document; where the two disagree, that is a defect to report, not something to resolve by picking one.

Labels: **[V]** verified on real rows of the test wallet (scratch copy of the Phase 2b database, 10,402 activity rows), **[D]** from Polymarket's public docs, **[P]** a rule chosen here (see the decision number), **[A]** assumption, not tested on real data.

Section numbers 1 to 9 are kept from the Phase 1 proposal because other docs and the schema refer to them. §12 lists what changed.

## 1. Principles

1. The engine is deterministic: the same stored rows and the same `as_of` always give the same output. Every output carries `engine_version` and the `sync_run_id` it was computed from.
2. Missing data is never zero. Every money or share field is `integer | null`. An aggregate (a `_micro` sum over a set of markets, rows or component lines) sums its non-null inputs and always comes with counts of how many inputs it had and how many were null. **It is `null` whenever it has no non-null input**, whether because every input is null or because there are no inputs at all: a zero produced by summing nothing is a null that reads as a number. A zero therefore always means "inputs existed and they add up to zero". Counts are never null. A value derived from specific operands (a difference, a ratio, one market's net P&L) is `null` when any operand is null. (D-35, D-42) The `num()` helper in `lib/trader-stats.js:28` turns missing values into 0 and must not be reused.
3. The ledger is the source of truth. Polymarket's own P&L fields (`realized_pnl`, `avg_price`, `current_value`, `user-stats`) are stored only for reconciliation and are never an input to a metric or a mark.
4. Discrepancies are reported, never tuned away.
5. Money is integer micro-USD and shares are integer micro-shares (6 decimals each). Prices and payouts are integer micro-USD per whole share, from 0 to `ONE = 1,000,000`. Intermediate products exceed 2^53 (real rows reach 2×10^11 in both size and cash [V]), so all arithmetic is done in BigInt or an equivalent exact integer type. Floats appear only in the ratio outputs named in §5 and at the presentation edge.
6. One valuation function is used everywhere: `val(shares, p) = floor(shares × p / ONE)`. It is the arithmetic the redemption cash follows on real rows (§2.3).

## 2. The ledger

### 2.1 Inputs and order

- The engine runs for one wallet address `w` and one `as_of` (unix seconds, supplied by the caller; used only for price staleness).
- Rows: `raw_activity` where `proxy_wallet = w`. If more than one feed (`query_wallet`) contains rows for `w`, take them from the feed with `query_wallet = w`; if there is none, from the lexicographically smallest `query_wallet`; never from two. Rows with `proxy_wallet` NULL belong to no wallet and are never applied. They are counted in `n_rows_without_wallet` only for the feed with `query_wallet = w` (the feed the user asked for; a NULL-wallet row in another account's feed is that account's problem), and any such row caps the grade at C. (D-27)
- Order: stream `activity` by `seq` ascending. `seq` is API order, which is `(timestamp, sequence_id)`; on the real wallet `ts` never decreases along `seq` [V]. Stream `activity_tip` holds only TIP rows, which touch no position, so its order relative to the other stream does not matter; it is processed by `seq` after the `activity` stream.
- Identical rows are distinct events. Rows that differ only in `dup_ordinal` are each applied. The engine never deduplicates.
- Reference data: `outcome_tokens` (token → condition, outcome index), `markets` (`closed`, `final`, `neg_risk`, `metadata_status`, `outcome_prices_json`, `fetched_at`), `settlements`. Reconciliation inputs: the latest `raw_positions` and `raw_user_stats` snapshots.

### 2.2 Activity type → ledger entries

Each row becomes one ledger entry per affected token (or one wallet-level entry): `(wallet, ts, seq, raw_id, kind, condition_id, token_id, shares_delta, cash_delta)`. `Q` = `size_micro`, `U` = `usdc_size_micro`. Cash is from the wallet's point of view.

| Type (side) | Kind | Shares | Cash | Needs | Real rows |
|---|---|---|---|---|---|
| TRADE (BUY) | BUY | +Q on `token_id` | −U | token_id, Q, U | 8,874; no NULLs [V] |
| TRADE (SELL) | SELL | −Q on `token_id` | +U | token_id, Q, U | 303 [V] |
| SPLIT | SPLIT | +Q on every outcome token of `condition_id` | −U | condition_id, its full token list, Q, U | 15; Q = U on all; token_id NULL, outcome_index 999 [V] |
| MERGE | MERGE | −Q on every outcome token | +U | same | 13; Q = U on all [V] |
| REDEEM | REDEEM | see §2.3 | +U | see §2.3 | 971 in three shapes [V] |
| MAKER_REBATE, TAKER_REBATE, REWARD, YIELD | INCOME | none | +U | U | 49 / 43 / 4 / 94; Q = U; condition_id NULL [V] |
| REFERRAL_REWARD | INCOME | none | +U | U | none seen; shape assumed equal to the other income types [A] |
| DEPOSIT | FUNDING | none | +U | U | 5 [V] |
| WITHDRAWAL | FUNDING | none | −U | U | 16 [V] |
| TIP (IN) | FUNDING | none | +U | U | 10 [V] |
| TIP (OUT) | FUNDING | none | −U | U | 5 [V] |
| CONVERSION | unmapped | — | — | — | none on the test wallet; shape verified on other wallets, see §10 |
| MIGRATION, DIRECTIONAL_SPLIT, DIRECTIONAL_MERGE, THRESHOLD_COMPOSE, THRESHOLD_DECOMPOSE, any other type, TRADE or TIP with any other `side` | unmapped | — | — | — | none seen |

Rules that apply to every row (D-27):

- Cash always comes from `usdc_size_micro`, shares from `size_micro`. One is never substituted for the other, even where they were equal on every real row.
- `price` is not an input to any balance, cost or P&L. It is used only for the fee estimate (§5.3).
- `outcome_index` on TRADE rows is ignored; the token id is the key.
- A market is the row's `condition_id`. If `condition_id` is NULL on a TRADE and `outcome_tokens` knows the token, the token's condition is used; otherwise the row is wallet-level `unattributed` (cash counted in `unattributed_cash_micro`, grade capped at C).
- For SPLIT and MERGE the token list is every `outcome_tokens` row of the condition; it must have at least two tokens with indices `0..n−1`. If not (metadata missing), the shares are unknown.
- **NULL in a needed field.** The entry is still recorded, with `null` for what cannot be known:
  - `U` NULL → `cash_delta = null`. Shares are applied. From that row on, the token's `cost_micro` and `realized_pnl_micro` are `null` for the rest of the run.
  - `Q` NULL, or the token(s) cannot be determined → `shares_delta = null`. Cash is recorded if `U` is present. From that row on, all five state fields of the token (`shares_micro`, `cost_micro`, `realized_pnl_micro`, `unexplained_shares_micro`, `unknown_basis_proceeds_micro`) are `null` (of every token of the market when the row names no token).
  - A disposal with `U` NULL that has uncovered shares (§3.2): the uncovered shares are known and are added to `unexplained_shares_micro`; their proceeds are not, so `unknown_basis_proceeds_micro` of the token is `null` from that row on. With no uncovered shares it keeps its value.
  - Either way the token and the market get the flag `null_input`. The market's `gross_cost`, `cost_open`, `realized_pnl`, `unknown_basis_proceeds`, `open_value`, `unredeemed_pnl`, `unrealized_pnl` and `net_pnl` are all `null`, its episodes are `null`, its status is `unknown`, and it is excluded from every metric and counted in `n_excluded`. Its `cash_net_micro` is `null` if any cash is unknown; `cash_known_micro` (the sum of the known cash) and `n_null_cash` are always reported.
  - Income or funding row with `U` NULL: counted in that line's `n_null`; the line's total is the sum of the others (principle 2).
- **Unmapped type.** No entry is produced and nothing is guessed, including the cash. The type is counted in the wallet's `unmapped_types` (`{TYPE: count}`), the wallet gets the flag `unmapped_activity` and the grade is capped at C (D-24). If the row names a `condition_id`, that market and its tokens get the flag `unmapped_activity` (not `null_input`) and their figures are null exactly as for a NULL-size row that names no token; the row counts as one unknown cash delta of the market. The cash of an unmapped row is never signed or booked: the wallet reports `unmapped_cash_abs_micro` (the sum of the absolute `usdc_size` of unmapped rows, an aggregate) and `unmapped_cash_n_null`. CONVERSION is the exception to "names a market": its `condition_id` is an event id, see §10.
- `U = 0` with `Q > 0` is applied as written (free shares, or a worthless redemption). Zero is a value; only NULL is missing.
- **Zero-share rows** (D-41). A TRADE, SPLIT, MERGE or token-level REDEEM row with `Q = 0`:
  - `U = 0`: nothing happens and nothing is flagged. The row is a no-op: it creates no ledger entry, no token and **no market** (a condition whose only rows are such no-ops is not in the output and not in `n_markets`, so it is not a breakeven and not in any rate or concentration figure). It is still a recorded row for (I4): it counts in `n_rows_applied` (D-51).
  - `U` NULL: an unknown amount of cash moved for no shares. Acquire and dispose are not called and no token state changes in value. The token (if named) and the market are flagged `null_input` and `zero_share_row`; the market is treated as `null_input` (§2.2 above: figures null, `cash_net_micro` null, the row counted in `n_null_cash`, status `unknown`), and its `unallocated_cash_micro` is `null`. The fee estimate of the row is null (D-51).
  - `U ≠ 0`: cash moved for no shares. The ledger cannot attach it to any position, as a cost or as a gain. Nothing changes in `S`, `C`, `R`, `X` or `P`. The signed cash (`−U` for BUY and SPLIT, `+U` for SELL, MERGE and REDEEM) is added to the market's `unallocated_cash_micro`, the token (if named) and the market are flagged `zero_share_row`, and the market is ineligible (§3.4). The fee estimate of such a row is null.
  - Consequence: acquire and dispose (§3.2) are only ever called with `q > 0`, so a token never has cost without shares.

### 2.3 REDEEM (D-28)

Three shapes exist in real data [V]:

| Shape | How to recognise | Real rows | What `size` is |
|---|---|---|---|
| Token-level | `token_id` present | 900 | Shares burned. Equal to the ledger's held balance in 899 of 899 rows that could be checked (the other is a combo market without metadata, where it equals the sum of the buys). Cash = `val(size, payout)` exactly in all 899: 629 with no rounding, 270 where an odd micro-share at payout 0.5 was floored |
| Index-only | `token_id` NULL, `outcome_index` a real index (not 999) | 19, all 2026-10-17 to 10-21, all on the winning outcome of a one-winner market | `size = usdc_size` on all 19. With a payout of 1, shares and cash are the same number, so these rows cannot show which one `size` is |
| Market-level | `token_id` NULL, `outcome_index` 999 or NULL | 52, all 2026-10-18 to 10-21, all in 50-50 markets | **Cash, not shares**: `size = usdc_size` on all 52, and `usdc_size = Σ val(held_i, payout_i)` exactly on all 52 (47 with one leg held, 5 with both). This contradicts the openapi text "bare sizes are shares, never USD" [D] |

Rules:

1. **Token-level.** Dispose (§3.2) of `Q` shares of `token_id` for proceeds `U`. Needs `Q` and `U`; needs no market metadata. A losing token is the same rule with `U = 0`: the shares go and the realized P&L is minus their cost. If `Q` is less than the balance held, the rest stays in the ledger and the token is flagged `redeem_partial`. If `Q` is more, the excess is unexplained inventory (§3.4). If the settlement is `agree` and `U ≠ val(Q, payout)`, the token is flagged `redeem_cash_mismatch`; the cash on the row is still what is booked and the market stays eligible. With no `agree` settlement the check cannot run and the token is flagged `redeem_unverified`.
2. **Index-only.** The token is the `outcome_tokens` row of `(condition_id, outcome_index)`. `size` is not read. **All shares held of that token are burned**: dispose of the held balance `S` for proceeds `U`. Needs `U` and the token mapping.
3. **Market-level.** `size` is not read. **All shares held of every outcome token of the condition are burned.** Needs `U` and the token list. Proceeds are divided among the tokens for the token-level figures: if the settlement is `agree` and `Σ val(S_i, payout_i) = U`, token `i` gets `val(S_i, payout_i)`; otherwise each token gets `floor(U × S_i / Σ S)` with the remaining micro-dollars going one each to the held tokens in outcome-index order, and the tokens are flagged `basis_allocated`. The market-level figures do not depend on this division.
4. For shapes 2 and 3, where the shares burned are inferred:
   - settlement `agree` and `U ≠ Σ val(S_i, payout_i)` over the burned tokens → flag `redeem_inventory_mismatch`. The cash says the ledger's balance is not what was redeemed, so the market is excluded from totals and rate metrics like unexplained inventory (§3.4);
   - no `agree` settlement → the check cannot run: flag `redeem_unverified`. The market stays eligible: its cash is known and it is flat;
   - nothing held (`Σ S = 0`): with `U = 0` nothing happens. With `U > 0` cash was paid for shares the ledger never held, and how many is not known. No disposal is run. **Index-only row:** `U` is added to the indexed token's `P`, and that token's `unexplained_shares_micro` becomes `null` from that row on (shares were redeemed; the row does not say how many). **Market-level row:** there is no token to carry it, so `U` is added to the market's `unallocated_cash_micro` (§4.1) and no token gets a ledger entry. Either way the market is flagged `unexplained_inventory` and is ineligible. The payout check is not run;
   - index-only row whose outcome pays anything other than 1 → additionally flag `redeem_shape_unverified`, because no such real row has been seen.
5. If the token or token list cannot be determined (shapes 2 and 3 on a market without metadata), `shares_delta` is null and the NULL rule of §2.2 applies.
6. **No row for a losing token is ever assumed.** Per-outcome $0 rows are documented from 2026-08-10 and it is unverified whether older redemptions were back-filled [D]. A loser that was held and has no REDEEM row simply stays in the ledger as resolved-but-unredeemed inventory, valued at its payout of $0 (§3.5). The market's P&L is the same either way.

Reason for "burn all held" on rows without a token: `size` is demonstrably cash on the market-level rows, the row carries no share count, and on-chain a CTF redemption burns the caller's whole balance of each redeemed outcome [A: contract behaviour, not re-verified this phase; the neg-risk adapter takes explicit amounts]. The cash check in rule 4 is what keeps this inference honest.

Reason for reading `size` on token-level rows rather than "all held": it is what the row states, and it lets a redemption of shares the ledger never saw acquired surface as unexplained inventory instead of being silently capped.

### 2.4 Settlement source (D-29)

Payouts come **only** from `settlements` rows with `status = 'agree'`. `payout_i` is `payouts_json[i]` converted exactly to micro-USD; every entry must be an integer number of micro-USD between 0 and `ONE` and the entries must sum to `ONE`, otherwise the payout is treated as unknown. When the condition's token list is known, the vector must have exactly one entry per token; a vector of another length is unknown too. `markets.payouts_json`, `markets.outcome_prices_json` of a closed market and `outcome_tokens.payout_micro` are never read as payouts: they hold Gamma's vector whatever the status.

| Situation | Payout | Effect |
|---|---|---|
| `agree` with a usable vector (above) | known | Shares still held are valued at it (§3.5); REDEEM cash is checked against it |
| `unconfirmed` or `conflict`, or `agree` with an unusable vector | unknown | Shares still held have open value `null`, reason `payout_unknown`; market status `payout_unknown`; not a win, not a loss, counted. Neither source's vector is used |
| `markets.closed = 1` or `markets.final = 1` and no settlement row | unknown | Same as above |
| Market flat (all shares sold, merged or redeemed) | not needed | P&L is the cash and is unaffected by the settlement status |

A market's settlement time is `settlements.closed_at` (may be NULL).

## 3. Cost basis and valuation

### 3.1 Choice: weighted average cost per (wallet, token), cash basis (D-8, D-30)

Reasons, unchanged from Phase 1:

- Shares of one token are fungible and Polymarket has no tax lots, so FIFO adds bookkeeping without adding truth.
- Polymarket's own `avg_price` is an average-cost figure, so reconciliation compares like with like.
- Total P&L of a position that has gone flat is the same under WAC, FIFO and LIFO. The method only changes how P&L is split across time while a position is partly open.

WAC cannot give per-lot holding periods; holding period is defined per episode (§4). The share-weighted FIFO variant is deferred (§5.5.6, D-60).

**Fees are cash basis.** `usdc_size` on a TRADE row is the cash that moved, fee included [V]. A buy's fee is therefore inside its cost and a sell's fee is already out of its proceeds. There is no separate fee entry. The fee shown to the user is an estimate derived from `price` (§5.3) and is never added to or subtracted from any P&L figure.

### 3.2 The exact rule

State per token: `S` shares (≥ 0), `C` total cost of the shares held (≥ 0), `R` realized P&L, `X` unexplained shares, `P` unknown-basis proceeds. All integers, all start at 0. No average price is ever stored; `C / S` is computed for display only.

**Acquire** `q` shares for cash `c` (BUY; SPLIT per token):

```
S ← S + q
C ← C + c
```

**Dispose** of `q` shares for proceeds `p` (SELL; MERGE per token; REDEEM):

```
covered   = min(q, S)
uncovered = q − covered
if uncovered > 0:                       # §3.4
    p_cov = floor(p × covered / q)
    P ← P + (p − p_cov);  X ← X + uncovered;  flag unexplained_inventory
else:
    p_cov = p
if covered = 0:  cost_out = 0           # nothing held: S = 0 and C = 0
else:            cost_out = floor(C × covered / S)
R ← R + p_cov − cost_out
C ← C − cost_out
S ← S − covered
```

Both are only ever called with `q > 0` (zero-share rows are handled in §2.2, and a REDEEM without a token that finds nothing held in §2.3 rule 4). Two invariants follow and the engine should assert them: `S = 0` implies `C = 0`, and `C ≥ 0`.

Consequences, each tested by a fixture:

- When a token goes flat (`covered = S`), `floor(C × S / S) = C`: all remaining cost leaves and `C` is exactly 0, whatever the sequence of partial sells. No separate "last disposal takes all" rule is needed; the first version of this spec stated one and it was redundant.
- For a token with no unexplained shares, `R = Σ proceeds − Σ cost of the shares disposed`, exactly, so the cash-flow identity (§6.1) holds to the micro-dollar.
- Rounding is `floor` in every partial disposal (`cost_out`) and in the covered share of proceeds (`p_cov`); what is left carries the remainder. Floor against round-to-nearest changes no total of a position that ends flat; it moves under a micro-dollar between two realizations, which is visible while the position is partly open. Fixtures `37` and `38` end partly open so that the choice is pinned.
- An implementation that stores an average price per share (rounded or truncated) instead of total cost gives different numbers in fixture `37`.

### 3.3 SPLIT and MERGE (D-31)

No price history is synced, and `price` on SPLIT rows is a constant 0.5 on all 15 real rows [V], so it says nothing about the market. Cost is therefore allocated **equally**:

- SPLIT of `Q` sets for cash `U` over `n` outcome tokens: `base = floor(U / n)`, `r = U − base × n`. The token with outcome index `i` acquires `Q` shares at cost `base + 1` if `i < r`, else `base`. Tokens are flagged `basis_allocated`.
- MERGE of `Q` sets for cash `U`: the proceeds are divided by the same formula and each token disposes of `Q` shares for its part. Tokens are flagged `basis_allocated`.

What does and does not depend on the allocation:

- The costs always sum to `U` exactly, so the market's `cash_net`, total cost, **net P&L**, and its realized P&L once it is flat or settled are independent of the allocation.
- While a market is partly open, the division of its net P&L into realized and unrealized does depend on it, as do all token-level figures. That is what `basis_allocated` marks. (The Phase 1 text said market P&L did not depend on the allocation at all; that was too strong.)

If `Q ≠ U` on a SPLIT or MERGE row (never seen), the row is applied as written and the market is flagged `split_size_cash_differ`.

### 3.4 Unexplained inventory (D-32)

The Data API has no transfers [V]. Shares that are sold, merged or redeemed without having been acquired in the ledger are a transfer in, a missing row, or a type not yet mapped. The engine cannot tell which and does not guess.

- The balance never goes negative. The disposal is divided as in §3.2: the covered part is accounted normally; the uncovered shares are added to `X` and their share of the proceeds to `P`. A later buy is a new acquisition and does not offset `X`.
- The cost of the uncovered shares is unknown, so the market's net P&L is unknown: `net_pnl_micro = null`, `outcome = null`. `realized_pnl_micro` still reports the covered part and `unknown_basis_proceeds_micro` reports `P`.
- The market is flagged `unexplained_inventory` and is **ineligible**: excluded from every wallet total and every rate metric, counted in `n_excluded`, with its cash reported in `excluded_cash_known_micro`. The grade is capped at C.
- A transfer **out** leaves no trace in the activity. It is visible only as a ledger balance larger than the positions snapshot (§6.4); a market flagged `balance_mismatch` there is ineligible in the same way.

Flags that make a market ineligible: `null_input`, `unmapped_activity`, `conversion_unmapped`, `unexplained_inventory`, `redeem_inventory_mismatch`, `balance_mismatch`, `zero_share_row`. No other flag does. For the last five the ledger's own figures (balances, cost, `realized_pnl`, open value, `unrealized_pnl`) are still computed from the applied rows and reported; only `net_pnl`, `outcome`, `settlement_bucket` and the episodes are `null`, and the market enters no wallet aggregate.

### 3.5 Open value: the mark (D-33)

For a market in which some token has `S > 0`, in this order:

1. **Payout known** (an `agree` settlement whose vector passes the test of §2.4): `open_value = Σ val(S_i, payout_i)`, source `settlement`. A held token without an outcome index in the condition has no readable payout: the open value is then `null`, reason `payout_unknown`, as in 2. No price is used and nothing is stale. This is resolved-but-unredeemed inventory.
2. **Payout unknown** (§2.4): `open_value = null`, reason `payout_unknown`.
3. **Open market**:
   - Full sets first. If the condition's token list is known, `F = min_i S_i` over all its outcome tokens (0 if any is not held). `F` full sets are worth exactly `F` micro-dollars, because they can be merged for $1 each. No price is needed for them and they are never stale.
   - The remaining `S_i − F` shares of each token are valued at `val(S_i − F, price_i)`.
   - `price_i` is entry `i` of `markets.outcome_prices_json` (Gamma `outcomePrices`), as of `markets.fetched_at`. It must be a decimal between 0 and 1; digits beyond the sixth decimal are dropped, the market is flagged `price_truncated` and the wallet counts such markets in `price_truncated_n`. This is market data. Polymarket's `current_price`, `current_value` and `unrealized_pnl` from the positions snapshot are never used.
   - If a token with remaining shares has no price (no market row, `metadata_status = 'missing'`, `outcome_prices_json` NULL, or `fetched_at` NULL), `open_value = null`, reason `no_price`. The full-set part is still reported in `full_set_value_micro`. That field exists only under this rule: it is `F` (0 when no full set is held) on an `open` market whose token list is known, and `null` on every other market (flat, settled, payout unknown, unknown status, or token list unknown) [fixture `51`].
   - A price is `stale` when `as_of − fetched_at > 3600` seconds. A stale price is still used; the market is flagged `stale_price` and the wallet reports how much of its unrealized P&L rests on stale prices.
   - Source is `full_set`, `price` or `full_set+price`.
4. A flat market has `open_value = 0`, source `none`.

Threshold of one hour: kept from the Phase 1 proposal [P]. It is a display threshold; it changes no number.

## 4. Position definitions

- **Token position**: (wallet, token). State `S, C, R, X, P` and flags. This is what Polymarket shows.
- **Market position** (primary unit): (wallet, condition), all outcome tokens together.
- **Episode**: a market position from flat to flat. Flat means every token of the market has `S = 0`. Walking the market's entries in ledger order, an episode opens at the entry that makes the market non-flat and ends at the entry after which it is flat again (`ended_by = 'flat'`). If the market is not flat at the end of the ledger: with a known payout (§2.4; an `agree` settlement whose vector is unusable is not one) the episode is ended by the settlement (`ended_by = 'settlement'`) and its `closed_ts` is the later of `settlements.closed_at` and the episode's last entry (`null` if `closed_at` is NULL); otherwise it is open (`closed_ts = null`, `ended_by = null`). Each episode reports `opened_ts`, `closed_ts`, `ended_by`, `gross_cost_micro` and `realized_pnl_micro` (the acquisitions and realizations inside it) and `unredeemed_pnl_micro` (the market's, on an episode ended by settlement; else 0). Flatness is tested after each row, so a redemption written as two rows ends the episode at the second. Episodes are `null` for ineligible markets.
- **Event group** (3c): market positions sharing a Gamma event.

Why market-level is primary: a trader who buys both outcomes, or splits and sells one leg, has one winning and one losing token by construction. Counting tokens would understate win rate for hedgers and overstate sample size.

### 4.1 Market fields (exact)

| Field | Definition |
|---|---|
| `cash_net_micro` | Sum of the market's cash deltas; `null` if any is unknown |
| `gross_cost_micro` | Sum of cash paid in BUY and SPLIT entries that acquired shares (zero-share rows are not cost, §2.2); 0 for a market with none |
| `carried_cost_micro` | Cost of the shares carried to settlement, see "Settlement bucket" below |
| `cost_open_micro` | `Σ C` over its tokens |
| `realized_pnl_micro` | `Σ R` over its tokens: P&L realized in cash by sells, merges and redemptions (covered shares only) |
| `unknown_basis_proceeds_micro` | `Σ P` over its tokens |
| `unallocated_cash_micro` | Signed cash of the market's rows that could not be attached to any token's shares: zero-share rows with cash (§2.2) and market-level REDEEM rows that found nothing held (§2.3 rule 4). 0 for a market with no such row; any non-zero value comes with an ineligibility flag |
| `open_value_micro`, `open_value_source`, `open_value_reason`, `stale` | §3.5 |
| `unredeemed_pnl_micro` | `open_value − cost_open` when the source is `settlement`, else 0. On a `payout_unknown` market the 0 means nothing is recognised, not that the result is 0; the unknown part shows as a null `unrealized_pnl` |
| `unrealized_pnl_micro` | `open_value − cost_open` when the source is a price or full sets; 0 when flat or settled; `null` when `open_value` is null |
| `net_pnl_micro` | `realized_pnl + unredeemed_pnl + unrealized_pnl`; `null` if any is null or the market is ineligible |
| `status` | `unknown` (null input or unmapped activity); else `closed` if flat, or if shares are held and the payout is known (§2.4: an `agree` settlement with a valid vector); else `payout_unknown` if shares are held and §2.4 says the payout is unknown; else `open` |
| `outcome` | Only for eligible `closed` markets: `win` if `net_pnl ≥ 10,000` (one cent), `loss` if `net_pnl ≤ −10,000`, else `breakeven`. Otherwise `null` |
| `settlement_bucket` | Only for eligible `closed` markets, below |
| `eligible` | No ineligibility flag (§3.4) |
| `flags` | Union of its tokens' flags and its own: `unredeemed` (shares held, source `settlement`), `dust_carried`, `stale_price`, `price_truncated`, `no_price`, `payout_unknown`, `metadata_missing`, and the market-level ineligibility flags of §3.4 |

Per-market fields, `cash_known_micro` included, are plain values, not aggregates (a market whose only cash is unknown has `cash_known_micro = 0` with `n_null_cash = 1`, and adds 0 to `excluded_cash_known_micro`; read it with `excluded_cash_n_null`): a market with no realization has `realized_pnl_micro = 0`, a flat market has `open_value_micro = 0`. Principle 2's null-for-no-input rule applies to the wallet-level sums over markets and rows.

**Realized versus unrealized.** Realized-in-cash is `realized_pnl`. Shares of a settled market that were never redeemed have a final economic result, so `unredeemed_pnl` counts as realized everywhere (win rate, profit factor, monthly P&L, the headline realized figure) and is always shown as its own line. These are the "hidden losses" when the payout is $0. Unrealized is only inventory of markets that are still open.

**Settlement bucket** (D-34, D-45). Shares are *carried to settlement* if they were burned by a REDEEM entry or are held in a market whose payout is known. Their cost is the market's `carried_cost_micro`: the `cost_out` of every REDEEM disposal plus the `cost_open` of shares held at a known payout.

A position counts as carried only if a material part of its money rode to settlement: **`carried_cost × 100 ≥ gross_cost`** (at least 1% of everything paid into the market). Below that the market is `exited` and flagged `dust_carried`: its result came from its exits. Its P&L still includes the dust (redeemed or unredeemed); only the bucket changes. Reason: on the real wallet four markets hold 4,646 to 36,695 micro-shares of dust after selling out, and under a bare "any share carried" rule they were filed under `payout_1` / `payout_0`, where 3 of the 4 losses in `payout_1` were such dust [V, Quant Auditor]. The threshold is on cost, not value, so that a large losing position worth $0 at settlement is still `payout_0`. The 1% is a choice [P].

| Bucket | Rule |
|---|---|
| `exited` | Nothing was carried to settlement, or less than 1% of gross cost was (`dust_carried`): the position was closed by sells and merges |
| `payout_split` | Shares carried; payout known, kind `split`. A canceled market cannot be told from any other even split (D-23) and lands here |
| `payout_1` | Shares carried; payout known, kind `binary`; every carried token pays 1 |
| `payout_0` | Same, every carried token pays 0 |
| `payout_mixed` | Same, both winning and losing tokens were carried |
| `payout_unknown` | Shares were redeemed but the payout is not known (§2.4: no `agree` settlement, or one with an unusable vector) |

The bucket is read from the settlement, never inferred from a price near 0 or 1. Win or loss is decided by the sign of the P&L, not by the bucket.

## 5. Metrics

### 5.1 Scope

**Phase 3b (specified here):** net / realized / unrealized P&L, fees and income, true win rate with Wilson interval, profit factor, ROI (two variants), settlement breakdown, monthly P&L, concentration, the reconciliation checks (§6).

**Phase 3c (specified in §5.5):** attribution, event groups, entry and exit prices, holding period, sizing, capital deployed over time, return persistence, drawdown, pattern detectors, arbitrage observations, exposure.

Sets used below: `E` = eligible markets; `K` = eligible markets with status `closed` (their `net_pnl` is never null).

### 5.2 P&L totals

| Output | Formula |
|---|---|
| `n_markets`, `n_eligible`, `n_excluded` | Counts; `n_excluded = n_markets − n_eligible`. A market is every `condition_id` with at least one ledger entry or one unmapped row naming it, plus every condition that exists only as a `balance_mismatch` from the snapshot (§6.4) |
| `excluded_cash_known_micro`, `excluded_cash_n_null` | Aggregate of `cash_known_micro` over the excluded markets, and how many of them have unknown cash |
| `realized_cash_pnl_micro` | Aggregate of `realized_pnl` over `E` |
| `unredeemed_pnl_micro` | Aggregate of `unredeemed_pnl` over `E` |
| `realized_pnl_micro` | The two above added (null if `E` is empty): the headline realized figure |
| `unrealized_pnl_micro`, `unrealized_n`, `unrealized_n_null` | Aggregate of `unrealized_pnl` over markets of `E` with status `open` or `payout_unknown` |
| `unrealized_stale_micro`, `unrealized_n_stale` | Aggregate of the same over the markets flagged `stale_price` |
| `unvalued_cost_micro` | Aggregate of `cost_open` over the markets counted in `unrealized_n_null` |
| `trading_pnl_micro` | Aggregate of two components, `realized_pnl_micro` and `unrealized_pnl_micro`: the sum of those that are not null; null if both are |
| `income_micro` | §5.3 |
| `net_pnl_micro` | Aggregate of two components, `trading_pnl_micro` and `income_micro`: the sum of those that are not null; null if both are |
| `net_pnl_complete` | `true` only if `n_excluded = 0`, `unrealized_n_null = 0`, no income row has unknown cash, and there is no unmapped row, no unattributed row and no row without a wallet (engine version 2; fixture `53`) |

All of these follow principle 2: an aggregate with no non-null input is `null`. A wallet whose only market is excluded has `realized_pnl_micro = null`, `trading_pnl_micro = null`, `net_pnl_micro = null`, not 0 (D-42). A wallet with two open markets that have realized nothing has `realized_pnl_micro = 0`, because two markets were asked and both answered zero.

Unvalued inventory (no price, payout unknown) contributes no unrealized P&L: it is neither a gain nor a loss in the total, and it is always reported through `unrealized_n_null` and `unvalued_cost_micro`. Excluded markets contribute nothing and are reported through `n_excluded` and their cash. `net_pnl_complete = false` means the headline is a partial figure and the UI must say so; `true` means nothing the engine saw was left out, not that the feed holds everything (a transfer out, for example, shows only in §6.4). So a wallet whose only positions are unvalued shows `trading_pnl_micro = 0` (nothing realized, a fact about markets that were counted) with `unrealized_pnl_micro = null`, `net_pnl_complete = false` and the cost at stake in `unvalued_cost_micro`; that zero is not an empty sum. Whether the headline should instead be withheld in that case is the open question recorded under D-35.

- Source data: the ledger, `settlements`, `markets` prices. Assumptions: the activity feed is complete (checked by §6 and §7, not assumed silently).
- Limitations: the mark is not an exit value (no liquidity model); `basis_allocated` markets have an arbitrary realized/unrealized division while open.
- Validation: every fixture; identity §6.1; test wallet against §6.2 and §6.3.

### 5.3 Fees, income, funding

**Income.** One line per type (`MAKER_REBATE`, `TAKER_REBATE`, `REWARD`, `YIELD`, `REFERRAL_REWARD`): `{micro, n, n_null}`, present only for types that occur; `income_micro` is the aggregate of all income rows (null when there is no income row with known cash). Income is never part of any market's P&L, even if a row names a market (none does on the real wallet [V]).

**Funding.** `deposits_micro`, `withdrawals_micro`, `tips_in_micro`, `tips_out_micro` (each a positive aggregate, null when there is no such row with known cash), `net_micro` (the aggregate of all funding rows signed: deposits and tips in positive, withdrawals and tips out negative), `n_null`. Funding is excluded from every P&L figure. It is not known to be complete: `/v2/user-stats` returns `deposits` and `withdrawals` as null [V].

**Fee estimate** (D-39). Per TRADE row, with `notional = round_half_up(Q × price)` computed exactly from the decimal text of `price` (the shortest text that reproduces the stored number):

```
fee_estimate = U − notional      (BUY)
fee_estimate = notional − U      (SELL)
```

`fees_estimated_micro` is the sum over trades where it can be computed, `fees_n_null` the trades where `price`, `Q` or `U` is missing. It is computed for every TRADE row of the wallet, eligible market or not, and per market. It is an estimate because `price` is rounded and on most rows is simply `U / Q`: on the real wallet 8,662 of 9,177 trades give exactly 0, none is negative, and the total is $14,026.35 against Polymarket's `fees_paid` of $13,801.73 (1.6% apart) [V]. The difference is reported in §6.3 and nothing is adjusted. No P&L figure uses this number.

### 5.4 Rate metrics (all over `K` unless stated)

**True win rate.** `wins`, `losses`, `breakeven` = counts of `outcome` over `K`. What is not in the sample is reported: `n_excluded` (ineligible markets), `n_open` and `n_payout_unknown` (eligible markets with that status).

```
n = wins + losses
rate = wins / n                                       (null if n = 0)
z = 1.959963984540054
centre = (rate + z²/(2n)) / (1 + z²/n)
half   = z × sqrt(rate(1 − rate)/n + z²/(4n²)) / (1 + z²/n)
wilson_low = max(0, centre − half);  wilson_high = min(1, centre + half)     (null if n = 0)
```

Position level, never per transaction. Includes resolved-but-unredeemed positions. Limitation: bets inside one event are correlated, so the interval is too narrow for a wallet that bets many markets of the same event; the event-group figure (3c) is the conservative one, and statistical statements are suppressed below 30 event groups.

**Profit factor.** `gross_win_micro = Σ net_pnl` over markets of `K` with `net_pnl > 0`; `gross_loss_micro = −Σ net_pnl` over those with `net_pnl < 0` (by sign, so breakeven dust is included and `gross_win − gross_loss = Σ_K net_pnl` exactly). Both are sums over all of `K` (of the positive part and of the negative part of each market's P&L), so with `K` non-empty a zero is a real zero; with `K` empty both are `null`. `value = gross_win / gross_loss`; when `gross_loss = 0` the value is `null` with `reason = 'no_losses'`, and when `K` is empty it is `null` with `reason = 'no_closed_positions'`; never infinity.

The win/loss boundary is inclusive: `net_pnl = +10,000` is a win, `+9,999` a breakeven, `−9,999` a breakeven, `−10,000` a loss (fixture `39`).

**ROI**, three variants, all labeled (D-40, D-43). Output: `roi = {on_cost, on_peak_capital, on_peak_risk_capital, n_unvalued, unvalued_cost_micro}`, each variant `{pnl_micro, cost_micro or peak_micro, value}`:

- `on_cost`: `pnl_micro = Σ_K net_pnl`, `cost_micro = Σ_K gross_cost`, `value = pnl / cost` (null if cost is 0). Turnover ROI: it understates capital efficiency for a trader who recycles the same cash.
- Two peak-capital variants (D-43). Both use the same set on both sides of the ratio: `V` = eligible markets whose `net_pnl` is not null (closed, or open and valued). Unvalued markets are in neither the numerator nor the denominator and are reported next to the ratio as `n_unvalued` and `unvalued_cost_micro`. (The first version put their cost in the denominator and nothing in the numerator.)
  - `pnl_micro = Σ_V net_pnl` for both.
  - Walk the activity rows that touch a market of `V`, in ledger order. After **row** `j` at time `t_j`, with all of the row's entries applied, each market `m` of `V` contributes `0` if it has a known payout and a non-null `closed_at ≤ t_j` (its capital is no longer at work, redeemed or not); otherwise:
    - **`on_peak_capital`**: `cost_open_m` — all cash tied up in open positions.
    - **`on_peak_risk_capital`**: `max(0, cost_open_m − F_m)`, where `F_m` is the market's full sets at that moment (`min_i S_i` over all its outcome tokens, 0 if the token list is unknown), worth exactly `F_m` micro-dollars. This is cash exposed to the outcome: a full set can be merged back for $1 at any time, so cost up to its merge value carries no price risk.
  - A row is one step however many entries it has: a SPLIT, MERGE or market-level REDEEM is one entry per token, and between those entries half a set would look exposed, a state that never existed. On the main wallet the per-entry reading gives a risk peak of 122,008,167,851 instead of 97,750,153,938 micro, all of the difference from a MERGE row [V, blind recomputation; reproduced]. Fixture `51`.
  - `peak_micro` is the maximum over the rows; `value = pnl / peak` (null if the peak is 0 or `V` is empty).
  - Why two: on the real wallet the peak of all open cost is $283,053.69, of which $281,000 is full sets parked by a split (cash management, no bet) and $2,000 is the unvalued combo; the peak before the parking was $221,352.27 [V, Quant Auditor]. `on_peak_capital` answers "how much cash was tied up", `on_peak_risk_capital` answers "how much was at risk". **Neither is the headline.** `on_cost`, `on_peak_capital` and `on_peak_risk_capital` are always shown together, each labeled with what it divides by; which one, if any, is shown first is the user's open question (D-53). The two can differ a great deal: on the real wallet `on_peak_risk_capital` is 1.639 against 0.570 for `on_peak_capital` [V, Quant Auditor], because buying both outcomes of a market for under $1 in total forms full sets whose merge value offsets their whole cost, and that is this wallet's main activity. For such a trader the risk-capital figure says "almost nothing was at risk", which is true of price risk and silent about the cash that had to be found.
  - Limitation of both: idle cash is ignored, so they overstate the return on the trader's bankroll. `on_peak_risk_capital` also treats a both-sides purchase as riskless up to its full sets, whatever was paid for them.
- A third variant on net deposits is not computed: deposits are not known to be complete.

**Settlement breakdown.** For each bucket of §4.1: `{n, net_pnl_micro, gross_cost_micro, wins, losses, breakeven}` over `K`. All six buckets are always present; an empty bucket has `n = 0` and `null` sums (principle 2). The buckets partition `K`, so their non-null sums add up to the totals over `K`.

**Monthly P&L** (D-36). Each realized amount is dated and assigned to its UTC calendar month:

- a SELL or MERGE realization: the row's `ts`;
- a REDEEM realization and `unredeemed_pnl`: `settlements.closed_at` when the settlement is `agree` and it is non-null; otherwise the REDEEM row's `ts`; unredeemed P&L with no date goes to `monthly_undated_pnl_micro`;
- income: the row's `ts`.

Output: `monthly = [{month: 'YYYY-MM', realized_pnl_micro, income_micro}]` for every month with an amount, ascending, over `E`. "An amount" means a dated event, not a non-zero sum: a month has an entry when at least one realization of an eligible market (a SELL, MERGE or REDEEM disposal, or an unredeemed result) or one income row with known cash is dated in it, even if those amounts are exactly 0 or cancel to 0; then the field is `0`, a real zero. A BUY or SPLIT realizes nothing and creates no entry (D-52). Within a month, a field with no event is `null`, and `monthly_undated_pnl_micro` is `null` when nothing is undated. The non-null `realized_pnl_micro` of the months plus the undated amount add up to the wallet's `realized_pnl_micro` exactly. Unrealized P&L is not in the monthly series. Reason for dating at settlement: the result is fixed when the market settles; the redemption time is when the user clicked, and a loser may never be redeemed. Dating at settlement keeps the series from moving when an old position is finally redeemed.

**Concentration.** Over `K`. `top_k_pnl_micro` for k = 1, 5, 10, 20: the sum of the k largest positive `net_pnl` (all of them if fewer). With `K` non-empty and no positive market, `top_k_pnl = 0`; with `K` empty it is `null`. `top_k_share = top_k_pnl / gross_win` (null if `gross_win` is 0 or null). `hhi_cost = Σ gross_cost² / (Σ gross_cost)²` (null if the denominator is 0). By event and by category: 3c.

Ratio outputs (`rate`, `wilson_*`, `value`, `top_k_share`, `hhi_cost`) are the only floats the engine emits. Each is accompanied by its integer numerator and denominator.

### 5.5 Phase 3c analytics

Output: one new top-level key `analytics` of the engine's output. Nothing in §5.2 to §5.4 changes. Fixtures: `research/engine/fixtures/3c/` (`60` to `133`, `c1` to `c5`), cited below as [60] and so on. Top-level keys of `analytics`: `params`, `category_map_version`, `markets`, `attribution` (`total`, `income_micro`, `by_category`, `by_market_type`, `by_settlement_bucket`, `by_month`), `event_groups`, `units`, `entry_price`, `holding`, `sizing` (`cost`, `share_at_entry`), `capital`, `persistence` (`months`, `undated_pnl_micro`, `undated_cost_micro`, `best_month`, `rolling_30d`, `split_half`), `drawdown` (`realized`, `mark_to_market`), `detectors` (one object per detector, under the detector's name), `observations` (`set_purchases`, `neg_risk_sets`, `late_sub_payout_buys`), `exposure` (`total`, `by_category`, `by_event`), `statistics`. The engine output is for storage; everything a person or an AI reads is the display form of §5.5.15.

#### 5.5.1 Inputs, sets, parameters, rounding

- **Sets.** `M` = every market of the output; `E`, `K` as in §5.1; `V` = `E` with a non-null `net_pnl` (§5.4). Markets outside `E` contribute to counts only. Every amount is an aggregate under principle 2: no input means `null`, never 0. Counts are never null.
- **New market inputs**, all optional with default `null`: `tags_json` (Gamma's array as stored), `event_id` (text), `market_type` (Gamma `sportsMarketType`). They are columns of `markets`; the loader must add them to its SELECT (`research/engine/loader.js` does not read them today). They are untrusted text: compared, grouped and printed, never interpreted.
- **`category_map`**: optional input; default is the table of §5.5.3.
- **`analytics_params`**: optional input; any key not given takes its default. The values used are echoed in `analytics.params` [c2, 80, 86, 87]. Invalid input stops the run: `runEngine` throws an Error whose message starts with `invalid_analytics_params` or `invalid_category_map`, never a partial result. Invalid are: an unknown key; a value that is not a non-negative safe integer; a `min_*` below 1; `max_empty_windows_pct` above 100; `late_entry_window_s` not one of the six **ladder values** 600, 1,800, 3,600, 7,200, 21,600, 86,400 (a constant, not a parameter; D-76) [115]; `entry_bucket_edges_micro` not strictly ascending, not starting at 0 (cheaper markets would drop out of the sums) or with an edge that is not a multiple of 10,000; a map without a version, with a repeated slug, or using the category `uncategorized` [106, 107].

| Parameter | Default | Used in |
|---|---|---|
| `near_resolution_price_micro` | 950,000 | §5.5.10 |
| `late_entry_window_s` | 3,600, provisional (D-76); a ladder value | §5.5.10 |
| `late_sub_payout_window_s` | 3,600 | §5.5.11 |
| `min_event_groups` | 30 | §5.5.4 |
| `min_event_groups_per_half` | 15 | §5.5.8 |
| `min_event_groups_per_period` | 5 | §5.5.8 |
| `min_months` | 3 | §5.5.8 |
| `min_rolling_span_days` | 60 | §5.5.8 |
| `min_decided_event_groups` | 30 | §5.5.8 (D-75) |
| `min_trading_months` | 3 | §5.5.8 (D-75) |
| `max_empty_windows_pct` | 50 | §5.5.8 (D-75) |
| `entry_bucket_edges_micro` | 0, 10,000, 50,000, 100,000, 200,000, 300,000, 400,000, 450,000, 500,000, 550,000, 600,000, 700,000, 800,000, 900,000, 950,000, 990,000 | §5.5.5 |

- **Rounding.** Amounts are exact integers. Prices and ppm shares are floored (the set cost alone is rounded up, §5.5.10). Ratios are floats of two reported integers, null when the numerator or denominator is null or the denominator is 0.
- **Quantiles** (nearest rank, no interpolation): of `n` sorted values, quantile `j/4` is value number `ceil(n × j / 4)`, counting from 1. Weighted, with integer weights summing to `W`: the first value, in sorted order, whose cumulative weight `c` satisfies `c × 4 ≥ W × j`; all null when `W = 0` or there are no values [66, 67, 68].
- **Rates.** Every `rate` (groups, buckets, units, event groups) comes with `n_decided = wins + losses` and `rate_sample_below_min` (`n_decided < min_event_groups`, so 30 is enough). The flag is information: nothing is hidden by it, and for markets, episodes and tokens it compares a count of correlated units with a minimum meant for event groups, so `false` is not a proof of anything [62, 110].
- **`close_ts` of a market**: `settlements.closed_at` when the settlement is `agree` and it is non-null, whatever the vector, else `null`: the same time as the dating of §5.4, so an agree settlement with an invalid vector has a close and an unknown payout [111]. Rules that need a payout say so. `closed_at` is Gamma's `closedTime`: when the market was resolved and closed, which can be later than the moment its outcome was decided and than the last trade. It is the only end time used. `markets.end_at` is not used: on the main wallet 10 of 841 settled markets closed after it [V], so it did not mark the close there.

#### 5.5.2 What the engine must expose

Computed from existing output: per-market fields of §4.1, `wallet.monthly`, `episodes`, tokens' `S, C, R`. The 3b engine does **not** expose the following; they must be collected in the same pass over the rows, from the ledger, without a second implementation of the accounting:

| Needed | Definition |
|---|---|
| BUY totals per token | shares, cash and rows of BUY entries that acquired shares (`Q > 0`), and each such row `(ts, token, Q, U)` |
| SELL totals per token | shares and cash of SELL entries with `Q > 0` |
| SPLIT rows per market | count and cash of SPLIT entries with `Q > 0` |
| Set purchases (§5.5.10) | per market: BUY and SPLIT lots, MERGE rows, `S` of every token at the cut, and SELL rows after it |
| Trade months | UTC months of each market's BUY and SELL rows with `Q > 0` (§5.5.8) |
| Dated realization events | one per ledger row that disposed of at least one share: `pnl` = the change of the market's `Σ R`, `cost` = the change of its `Σ C` (positive), date as in §5.4 monthly (REDEEM at the agreed `closed_at`, else the row's `ts`; other rows at `ts`); plus one per market with an unredeemed result: `pnl = unredeemed_pnl`, `cost = cost_open`, dated at the agreed `closed_at`, undated when it is NULL. "Disposed" is decided by the shares, not by the row's `size`: a market-level REDEEM of worthless shares has size 0 and is an event [85] |
| Per episode | whether it contains a REDEEM entry, and `last_ts`, the `ts` of its last entry that is not a REDEEM. The 3b `closed_ts` of an episode ended by REDEEM rows is the click time and must not be used here |
| Per-row open cost | exists (`state.peak` in `ledger.js`), not in the output |

**Per-market output** `analytics.markets[condition_id]`: `category`, `category_rule_index`, `event_key`, `close_ts`, and for eligible markets (null otherwise) `buy_shares_micro`, `buy_cash_micro`, `avg_entry_price_micro`, `avg_exit_price_micro`, `entry_bucket`, `first_buy_ts`, `n_buy_rows`, `n_sell_rows`, `n_split_rows`, `peak_cost_micro`, `deployed_before_micro`, `share_at_entry_ppm`, `buy_payout_value_micro`, `sets_held_micro`, `sets_merged_micro`, `sets_counted_micro`, `sets_cost_dearest_lots_micro`, `set_margin_dearest_lots_micro`, and `holding[]`, one `{opened_ts, end_ts, end_kind, hold_s, cost_micro}` per episode (`hold_s = end_ts − opened_ts`, null when `end_ts` is; `cost_micro` the episode's gross cost). Within `E`: `peak_cost`, `deployed_before` and `share_at_entry` are null outside `V` [91]; `buy_shares` and `buy_cash` of a market without buys are 0, plain values as in §4.1, while its `avg_entry_price` is null; `buy_payout_value` is given only for markets with buys, a known payout of kind `split` and every bought token indexed, null otherwise, one-winner markets included [76]; the `n_*_rows` count rows with `Q > 0` only [105]. A market known only from the positions snapshot (§6.4) is in `M`, excluded, with its `event_key` from its `markets` row [105].

#### 5.5.3 Attribution

**Group record**, the same for every grouping, over a set `G` of markets of `M`:

| Field | Formula |
|---|---|
| `n_markets`, `n_excluded`, `n_closed`, `n_open`, `n_unvalued` | counts of `G`, `G∖E`, `G∩K`, `G∩(E∖K)`, and of those open ones with a null `unrealized_pnl` |
| `wins`, `losses`, `breakeven`, `rate`, `n_decided`, `rate_sample_below_min` | §5.4 over `G∩K`; `rate` null when wins + losses = 0; the last two §5.5.1 |
| `closed_net_pnl_micro`, `closed_gross_cost_micro`, `roi_on_cost` | aggregates over `G∩K`; their ratio |
| `realized_pnl_micro` | aggregate over `G∩E` of `realized_pnl + unredeemed_pnl` |
| `unrealized_pnl_micro` | aggregate over `G∩(E∖K)` of `unrealized_pnl` |
| `trading_pnl_micro` | the sum of the last two that are not null; null if both are |

**Identity** (integer equality; null counts as 0 in the sum; total `null` only when every group is null): for each grouping, the groups partition `M`, so `Σ n_markets = wallet n_markets`, `Σ realized = wallet realized_pnl`, `Σ unrealized = wallet unrealized_pnl`, `Σ trading = wallet trading_pnl`, `Σ closed_net = roi.on_cost.pnl`, `Σ closed_gross_cost = roi.on_cost.cost`. Income belongs to no group (`attribution.income_micro` repeats the wallet's figure). `attribution.total` is the group record over `M`. It held on the four stored wallets for the three groupings in the author's scratch script [V].

**`by_category`**: object keyed by the categories that have at least one market of `M` (excluded ones included); a category of the table without a market is not a key; `uncategorized` is always present and also carries `n_no_tags` and `n_unmapped`.

- The mapping table is `{version, rules: [{slug, category}]}`. A market takes the category of the **first rule in table order** whose `slug` equals, character for character, the `slug` of any of its tags. The order of the market's own tags, labels and ids play no part.
- `uncategorized` with reason `no_tags` (no market row, metadata missing, `tags_json` NULL or not a JSON array) or `unmapped` (a known tag list, possibly empty, with no matching rule). Never dropped. `uncategorized` is not allowed as a category in a table.
- `analytics.category_map_version` records the table's version with every output. Any change of rules or order is a new version and a decision row.
- Initial table, version **`2026-12-01.1`**, in this order: tennis→tennis, soccer→soccer, basketball→basketball, baseball→baseball, chess→chess, sports→sports_other, crypto→crypto, weather→weather, elections / global-elections / world-elections / us-presidential-election / midterms / primaries / mayoral-elections→elections, geopolitics→geopolitics, politics→politics, finance / economy / business→finance, tech→tech, science→science, pop-culture / mention-markets / awards→culture.
- Every rule is a tag present in the stored databases [V] (markets carrying it: main wallet + other three): tennis 728+0, soccer 85+6, basketball 2+0, baseball 1+0, chess 0+3, sports 816+9, crypto 0+5, weather 0+10, elections 4+54, global-elections 4+42, world-elections 2+18, us-presidential-election 4+18, midterms 5+6, primaries 0+10, mayoral-elections 1+2, geopolitics 3+36, politics 26+83, finance 0+28, economy 1+24, business 0+23, tech 0+24, science 0+3, pop-culture 7+2, mention-markets 10+0, awards 1+0. Order: specific sports before `sports`; elections before geopolitics before politics, because on the three other wallets all 54 `elections` markets and 25 of the 36 `geopolitics` markets also carry `politics` [V]; finance before tech, because 23 of the 24 `tech` markets are company-value markets that also carry `finance`.
- With it every market that has tags is mapped on these four wallets: 0 unmapped; 2 no_tags, the combos [V]. **This is fitted, not validated**: the 25 rules were chosen by reading the tags of these same four wallets and adding rules until none was left unmapped, so 0 unmapped is a result of the choice and says nothing about any other wallet. Other wallets will show unmapped tags, which is what `n_unmapped` is for.

**`by_market_type`**: list, named types ascending, then `{market_type: null, reason: 'no_market_type'}`, then `{market_type: null, reason: 'metadata_missing'}`; only groups with a market. Gamma fills the field for sports only (728 of 842 on the main wallet, 1 of 145 on the others [V]).

**`by_settlement_bucket`**: the six buckets of §4.1 over `K`, plus `not_closed` (`E∖K`) and `excluded` (`M∖E`), always all eight.

**`by_month`**: `{months: [{month, realized_pnl_micro}], undated_pnl_micro, unrealized_pnl_micro}`, the months of `wallet.monthly` (§5.4) whose `realized_pnl_micro` is not null, amounts unchanged. A month with income only is not a row here, because income belongs to no group (main wallet: 7 months in `wallet.monthly`, 6 here [V]) [95]. Identity: `Σ months + undated + unrealized = trading_pnl`, nulls counting as 0; here all terms can be null while the total is 0 (an eligible market that has realized nothing and has no value), so the "null only when every group is null" clause above holds for the three groupings and not for months.

Limitations: a market has one category, so a cross-category market is attributed to the first rule only; tags are Gamma's today, not as of the trade. Fixtures [60], [61], [90], [95], [c1], [c5].

#### 5.5.4 Event groups and other counting units

- `event_key` = `event:<event_id>`; a market with no event id (or no metadata) is its own group `market:<condition_id>` and is counted in `n_no_event_id`. Groups cover `M`.
- A group is **complete** when every market of the wallet in it is in `K`. A complete group has `net_pnl_micro` and `gross_cost_micro` = sums, and `outcome` by the one-cent rule of §4.1 applied to the sum. An incomplete group (an open, unvalued or excluded member) has null figures and no outcome: its result is not known.
- `event_groups = {n_groups, n_no_event_id, n_complete, n_incomplete, wins, losses, breakeven, rate, n_decided, rate_sample_below_min, wilson_low, wilson_high, interval_reason, max_markets_in_group, largest, groups[]}`; `groups` ascending by key; `max_markets_in_group` is 0 with no groups [c4]. `rate` over the **decided** groups, `n_decided = wins + losses` (also `statistics.n_event_groups`). `largest` shows how much rests on one event (lowest key on a tie, null when there is nothing to rank): `by_markets {event_key, n_markets, share_of_markets}` over `M`; `by_cost {event_key, gross_cost_micro, share_of_cost}` over the gross cost of `E`; `by_abs_pnl {event_key, net_pnl_micro, share_of_abs_pnl}`, the largest `|net P&L|` over the sum of `|net P&L|` of complete groups [110]. The Wilson interval (§5.4) is given only when `n_decided ≥ min_event_groups`, else null with `interval_reason = 'insufficient_sample'`.
- `units`: `{n, wins, losses, breakeven, rate, n_decided, rate_sample_below_min}`, where **`n` counts all units of that kind, breakevens included** (`n = wins + losses + breakeven`; for `event_group`, `n = n_complete`) and `rate = wins / (wins + losses)`, for `market` (= §5.4), `episode` (episodes of `E` whose `end_kind` in §5.5.6 is not `open`, result `realized + unredeemed`; an ended episode of a market that is open again counts), `token` (tokens of `K` with a ledger entry, result `R + val(S, payout) − C` while shares are held at settlement, else `R`) and `event_group`. Market is the headline. A token counts only if it has a ledger entry: a market-level REDEEM or MERGE gives none to an outcome with nothing held (main wallet: 980 tokens, not 1,027 [V]) [84, 85, c1]. Token results of `basis_allocated` tokens rest on an arbitrary split and are shown for comparison with Polymarket's counting only.
- Limitations: excluding incomplete groups selects on what has finished; one Gamma event is not proof of independence (two events can depend on the same match or election), so 30 groups is a floor, not a guarantee. Fixtures [62], [63], [84], [110].

#### 5.5.5 Entry and exit price

- Input: BUY entries with `Q > 0`, all outcome tokens of the market together. `avg_entry_price_micro = floor(buy_cash × ONE / buy_shares)`, null without buys. Cash is `usdc_size`: fees inside, so the figure can exceed ONE. SPLIT is not a purchase at an outcome price and is left out of both sums. For a both-sides position this is the share-weighted price over both legs.
- `avg_exit_price_micro = floor(sell_cash × ONE / sell_shares)` over SELL entries; MERGE and REDEEM are not sales. No distribution of it is computed.
- Output container `entry_price = {n_closed, n_not_closed, buckets, no_buys, fills}`, `n_closed = |K|`.
- **Buckets** over `K`: bucket of the largest edge `≤ avg_entry`. Lower edge inclusive, upper exclusive, the last unbounded; key is the lower edge in dollars with two decimals (edges are multiples of 10,000). A market without buys goes to `no_buys`. Each: `{lo_micro, hi_micro, n, wins, losses, breakeven, rate, n_decided, rate_sample_below_min, gross_cost_micro, buy_cash_micro, net_pnl_micro, roi_on_cost}`; `no_buys` has no edges; its `buy_cash_micro` is 0 when it holds a market (each such market's buy cash is 0, a plain value) and null when it holds none [64, c1, c3]. Cost and P&L are the whole market's (a split in it included), which is why `buy_cash` is shown beside `gross_cost`. All buckets always present.
- Identity: `Σ n + no_buys.n = |K| = n_closed`; `Σ net_pnl` and `Σ gross_cost` equal the totals over `K`. `n_not_closed = |E∖K|`.
- `fills`: for the same buckets, the BUY rows of `E` by their own `floor(U × ONE / Q)`: `{n_rows, shares_micro, cash_micro}`. No P&L: fills have none under average cost.
- Not computed: a gross-of-fee price (row `price` is rounded or equal to `U / Q` on most rows, §5.3). The edges are symmetric around 0.50, but the finer steps around 0.50 (and the ones near 1) were chosen by the author after seeing that the main wallet trades at 0.45 to 0.50 and near 0.99; they are not a neutral grid, and a bucket's result on that wallet is descriptive only. Fixtures [64], [87], [106].

#### 5.5.6 Holding period

Per episode of `E` (§4), from `opened_ts` to `end_ts`, seconds. The first row that applies:

| `end_kind` | When | `end_ts` |
|---|---|---|
| `open` | Shares are still held and the market's status is not `closed` (payout not known, or a held token without a readable payout), **also after a partial REDEEM** [118, 132] | null |
| `settlement` | Flat with a REDEEM entry in the episode, or not flat with status `closed` | `max(close_ts, last_ts)`; null when `close_ts` is null |
| `exit` | Flat by sells and merges only | `last_ts` |

`max` covers fills reported after the close: the hold is then 0, never negative. A REDEEM whose close time is unknown has an unknown end; the click time is not a substitute. Container `holding = {n_episodes, n_open, n_null_end, n, n_exit, n_settlement, n_dust_carried, min_s, p25_s, median_s, p75_s, max_s, cost_weighted: {total_cost_micro, p25_s, median_s, p75_s}}`, the statistics over the `n` episodes with a known end; weight = `gross_cost` of the episode. `n_episodes = n_open + n_null_end + n`; `n_null_end` counts episodes of `end_kind` `settlement` with a null `end_ts`; `n_exit` and `n_settlement` split `n`. `n_dust_carried` counts, among the `n`, settlement-ended episodes of `dust_carried` markets: their end is the settlement although their money left earlier.

Limitations: the whole cost is weighted from the episode's opening, so later buys look longer held. The share-weighted FIFO variant mentioned in §3.1 is **deferred**: it needs per-lot state the ledger does not keep. Fixtures [66], [67], [85], [111], [118].

#### 5.5.7 Sizing and capital over time

- **Cost**: `sizing.cost = {n, sum_micro, min_micro, p25_micro, median_micro, p75_micro, max_micro}` of `gross_cost` over `E`.
- **Share of capital at entry**, over `V`: `peak_cost` = the market's largest own `cost_open` after any activity **row** that touches it (all entries of the row applied, as in §5.4); `deployed_before` = the sum, just before the first row that touches it, at time `t`, of the other `V` markets' `cost_open`, a market with a known payout and `close_ts ≤ t` counting 0 (the rule of §5.4). `share_at_entry_ppm = floor(peak_cost × ONE / (peak_cost + deployed_before))`. Output `{n, n_null, min_ppm, p25_ppm, median_ppm, p75_ppm, max_ppm}` plus the coverage fields below; `n_null` a zero denominator. `peak_cost` is the market's own open cost and is not set to 0 at its close (a late fill after the close still counts in it); only *other* markets drop out at their `close_ts`.
- **Capital over time**, over `V`: after each **row** at `t_j` that touches it the market holds `cost_open` until the next such row, its `close_ts` if its payout is known (as in §5.4 and in `deployed_before`), or the last row of `V`, whichever is first. Top-level container `capital = {from_ts, to_ts, span_s, deployed_s, avg_deployed_micro}` plus the coverage fields: times of the first and last row of `V`; `deployed_s` = seconds in which at least one market held more than 0 (overlaps once); average = `floor(Σ cost × seconds / deployed_s)`, null when that is 0. Dividing by the span instead would let a late redemption click lower the average.
- **Coverage**, in both records: `n_excluded` (`M∖E`), `excluded_gross_cost_micro` and `excluded_gross_cost_n_null`, `n_unvalued` (`E∖V`), `unvalued_gross_cost_micro`, `n_unattributed_rows`, `n_unmapped_rows`, `n_rows_without_wallet` (the wallet's counts), `partial` (true when any of the five counts is above 0). The gross cost of an excluded market is **known** only when `zero_share_row` is its only ineligibility flag; with any other flag (unexplained shares, a balance mismatch, a conversion, unknown input, a redemption that does not fit) or no row at all (snapshot only) what was paid for its shares is not fully in the feed, so it is null and counted: the purchases seen are not its cost. When `partial`, capital is missing from `deployed_before`, the average and the shares; how much is not known [68, 91, 116, 128 to 131].
- Limitations: share of *deployed* capital, not of bankroll (deposits are not known to be complete); early positions show a large share because little else was open. Reading entries instead of rows would change none of these three figures (the intermediate open cost of a SPLIT or MERGE lies between the row's two ends and lasts 0 seconds); they are stated per row so that the walk is the one of §5.4. Size against market volume is **deferred**: only Gamma's lifetime volume as of the fetch is stored, not volume at entry. Fixtures [68], [83], [91], [116], [125], [128] to [131].

#### 5.5.8 Return persistence

From the dated events of §5.5.2 over `E`. **Period record**: `{realized_pnl_micro, disposed_cost_micro, roi, roi_reason, n_events, n_event_groups}`: sums of `pnl` and `cost`, distinct `event_key`s. `roi = pnl / cost`, withheld (`null`, `roi_reason = 'insufficient_sample'`) when `n_event_groups < min_event_groups_per_period`; `'no_cost'` when the sample is sufficient and the cost is 0. The sample test comes first, so a thin period with no cost, and an empty one, says `insufficient_sample` [92]. P&L is always given. The denominator is the cost of what was disposed of, not what was bought, in the period.

- **`months`**: one record per UTC month with an event; its P&L equals `wallet.monthly` where that is non-null [V on four wallets]. `undated_pnl_micro`, `undated_cost_micro` beside it.
- **Data minimums of the consistency statements** (`best_month` and `rolling_30d`), fixed by the user (D-75, frozen before the second blind check was compared). The first that fails is the reason: `too_few_decided_event_groups` (decided event groups of §5.5.4 `< min_decided_event_groups`); `too_few_trading_months` (UTC months with at least one BUY or SELL row with `Q > 0` of an eligible market `< min_trading_months`; redemptions, merges and splits are not trades, and profit plays no part); `mostly_empty_windows` (`empty 30-day windows × 100 > n_windows × max_empty_windows_pct`; with no window this passes) [98 to 101, 104, 112, 113].
- **`best_month`** `{status, reason, n_decided_event_groups, n_trading_months, n_months, n_months_sufficient, month, realized_pnl_micro, positive_months_pnl_micro, share}`: the largest month (earliest on a tie). `positive_months_pnl` = sum of the positive months (0 when months exist and none is positive). A month is *sufficient* with at least `min_event_groups_per_period` groups. `share = best / positive_months_pnl` with `status` `ok` unless, in this order: `no_events`; a data minimum above; `too_few_months` (sufficient months `< min_months`); `best_month_too_thin` (the best month is not sufficient): `status` `insufficient_sample`, share null. Last, `no_profitable_month` (`positive_months_pnl = 0`): `status` `not_defined`, share null because its denominator is 0; that is arithmetic, not a withheld statement, and is not in `suppressed` [69, 70, 101 to 104, 112, 113, 117].
- **`rolling_30d`** `{status, reason, span_days, n_windows, n_windows_thin, n_positive, n_negative, n_zero, n_empty, best, worst, n_positive_thin, n_negative_thin, n_zero_thin, thin_share_positive, thin_share_negative, thin_share_zero, windows[]}`: `d0`, `d1` = first and last UTC day with an event; `span_days = d1 − d0 + 1`; one window `[d − 29, d]` for every day `d` from `d0 + 29` to `d1`, each `{end_day, ...period record}`. An empty window (no event) has null P&L and is not a zero. `best` and `worst` are `{end_day, realized_pnl_micro}` over non-empty windows, earliest on a tie. A window is *thin* when it is not empty and has fewer than `min_event_groups_per_period` groups: thin windows are counted in the tallies like the others (there is no gate on them), `n_windows_thin` and the three `_thin` counts say how many, and `thin_share_x = n_x_thin / n_x` (null when `n_x` is 0) [119]. The **summary** (everything from `n_positive` to `thin_share_zero`) is null, with `insufficient_sample` and the first reason that holds, for `no_events`; `short_span` (`span_days < min_rolling_span_days`: under 60 days every two windows overlap); or a data minimum. It is withheld whole, its tallies included: the one exception to "counts are never null" in the engine output. `n_windows`, `n_windows_thin` and `windows[]` are always given there. `span_days` is a measurement and is null when there is no event [c3, c4]; a one-day span has 0 windows and `short_span`. Windows overlap by construction, so the tallies are not independent observations [71, 72, 87, 97 to 100, 112, 113, 119].
- **`split_half`** `{status, reason, first, second, n_shared_event_groups, both_halves_pnl_above_zero}`, `reason` null or `no_events`, `one_day_span`, `too_few_event_groups_in_a_half`: the first half is the first `floor(span_days / 2)` days from `d0`, the second the rest; each `{from_day, to_day, ...period record}`. `both_halves_pnl_above_zero` (a plain description: both realized sums are above 0) is given only when each half has at least `min_event_groups_per_half` groups, the minimum included; it is true only when both are strictly above 0 [92, 93]. **The halves share event groups**: a group with events in both counts in each, `n_shared_event_groups` says how many, and the halves are then not independent [120]. A span of one day, like no event, gives null halves and a null `n_shared_event_groups` (nothing was compared) [133].

Limitations: realized results only; a position opened in one half and settled in the other counts where it settled. The minimums of 5 groups per period, 3 sufficient months, 60 days and 15 groups per half are choices of the author (D-62, D-70). What the minimums do on the four stored wallets is reported in the decisions, not used to set them. Fixtures [69] to [72], [87], [92], [93], [97] to [104], [112], [113], [117], [119], [120].

#### 5.5.9 Drawdown

`drawdown.realized = {n_points, final_micro, max_drawdown_micro, peak_micro, peak_ts, trough_micro, trough_ts, recovered_ts, current_drawdown_micro, undated_pnl_micro, n_excluded, n_open, n_unvalued, n_unattributed_rows, n_unmapped_rows, n_rows_without_wallet, complete}`: cumulative sum of the dated events of `E`, one point per distinct `ts` (events of the same second are one point), starting from 0 before the first. Running peak starts at 0 with `peak_ts` null. `max_drawdown` = the largest `peak − value` (≥ 0), the earliest when equal; `peak_*`, `trough_*` describe it and are null when it is 0; `peak_ts` = the first time the peak value was reached, also when the curve returned to it before the fall; `recovered_ts` = the first point **after the trough** with value ≥ that peak, else null [94]; `current_drawdown` = running peak − final. `n_excluded` (`M∖E`), `n_open` (`E∖K`) and `n_unvalued` (`E∖V`, part of `n_open`) say what the curve does not contain; `n_unattributed_rows`, `n_unmapped_rows` and `n_rows_without_wallet` repeat the wallet's counts; `complete` is true only when `n_excluded`, `n_open` and these three are 0 and nothing is undated [73, 74, 116, 125, 128 to 130]. It describes what the engine saw, not whether the feed is complete. Also `n_points`, `final_micro`, `undated_pnl_micro` (not in the curve). Income is not included. Without events every amount and time is null and the count `n_points` is 0. No percentage is given: there is no capital base that would make it meaningful.

It says nothing about losses while positions were open. `drawdown.mark_to_market = {status: 'deferred', reason: 'price_history_not_synced'}`. Fixtures [73], [74], [94], [116], [125].

#### 5.5.10 Pattern detectors

Each is a rule over `E`, returning `{n_hits, hits[] (condition ids ascending), cost_micro (Σ gross_cost), net_pnl_micro, n_pnl_null, n_eligible, n_not_evaluable, n_evaluable, cost_basis, evaluable_gross_cost_micro, share_of_markets, share_of_cost, evaluable_gross_cost_ex_parking_micro, share_of_cost_ex_parking}` plus the extras named. **Denominators are the evaluable markets**: `n_evaluable = n_eligible − n_not_evaluable`, `evaluable_gross_cost` their gross cost, `share_of_markets = n_hits / n_evaluable`, `share_of_cost = cost / evaluable_gross_cost`; with no evaluable market both shares and the cost are null, because nothing was judged, while `n_hits` stays the count 0 [109]. `cost_basis` is always `'gross_cost_turnover_not_cash_used'`: costs here are gross (every buy and split counted), so the same dollars recycled count again; parking in particular is turnover, not cash used. The unit is the market, never the token or row. Without hits the amounts and `share_of_cost` are null and `share_of_markets` is 0 (null if no market is evaluable). The whole market's cost and P&L are reported, not only the part that shows the pattern. A market that cannot be judged is not a hit and is counted. Detectors overlap; their hits must not be added. They describe behaviour and prove no intent.

**Two cost shares.** `evaluable_gross_cost_ex_parking` leaves out the hits of `full_set_parking`, whose cost carries no price risk; `share_of_cost_ex_parking` divides by it (null for `full_set_parking` itself). On the main wallet parking is $1,131,000 of $2,762,987.93 of gross cost (40.9%; $625,000 of it in markets that are closed), so sub-payout buying is 51.8% of the evaluable cost and 87.8% without parking [V]. Both are shown. Full sets split inside a market that also has buys or sells stay in both totals. The hits of the other four detectors cannot be parking markets (they need a BUY), so the numerator is the same.

| Detector | A market is a hit when | Not evaluable | Extras | Fixtures |
|---|---|---|---|---|
| `near_resolution_buying` | it has buys and `avg_entry_price ≥ near_resolution_price` | none | — | [75], [86] |
| `sub_payout_split_buying` | payout known, settlement kind `split`, and `Σ_tokens val(BUY shares, payout) > buy_cash` (strict) | it has buys and the payout is unknown (open or unconfirmed markets included), or a bought token has no outcome index in a split market | `interpretation`, `selected_on_outcome`, `buy_cash_micro`, `buy_payout_value_micro`, `n_hits_with_sells`, `buy_cash_with_sells_micro`, `buy_payout_value_with_sells_micro` | [76] |
| `sets_bought_below_one` | `set_margin_dearest_lots > 0` (strict), see below | it has buys and the token list is unknown; or sets are held that cannot be counted yet and none was merged | `margin_basis` | [77], [89], [108], [127] |
| `full_set_parking` | at least one SPLIT, no BUY, no SELL (merging, holding and redeeming are allowed) | none | `split_cash_micro` | [78] |
| `late_entry` | `first_buy_ts ≥ close_ts − late_entry_window` (after the close included) | it has buys and `close_ts` is null | `interpretation`, `provisional`, `window_s`, `lead_time_s`, `by_window` | [79], [80], [114], [115] |

**`sub_payout_split_buying` is hindsight.** The rule reads the settlement: it selects markets by how they ended, so its hits are expected to be mostly winners (main wallet: 671 hits, 670 wins, 0 losses, 1 breakeven [V, Quant Auditor]). It says what happened, not that anything was known or repeatable. Fixed fields: `interpretation = 'outcome_description_selected_on_the_settlement'`, `selected_on_outcome = true`. The record has no "edge" and no payout-minus-cost amount (both removed): for a hit whose shares were never sold, payout value less cash **is** the market's net P&L, which the record already carries (equal on 647 of the 648 such hits of the main wallet, one differs by one micro [V, Quant Auditor]). `buy_cash` and `buy_payout_value` stay as ingredients; their difference must not be presented beside net P&L as a separate amount. For a hit with a SELL the payout value includes shares sold before settlement, which were never paid it: those hits are counted and their cash and value given apart (main wallet: 23 hits [V]). **Limitation**: a win rate of the hits is not computed, but it can be derived from `hits[]` and the markets' outcomes; it must not be shown as a measure of skill, since the settlement chose the markets. Hits are decided on everything bought, so that selling does not move a market in or out of the description.

**`late_entry` measures time to Gamma's close, not to the outcome.** Fixed field: `interpretation = 'time_to_market_close_not_time_to_the_outcome'`. The count depends on the window: on the main wallet the count is 29, 290, 420 and 658 at 30 minutes, 1, 2 and 6 hours [V]. So the count is never shown alone: `lead_time_s = {n, min, p25, median, p75, max}` of `close_ts − first_buy_ts` over all judged markets (negative after the close), and `by_window`, for each ladder value in order, `{window_s, n_hits, cost_micro}` by the same inclusive rule (cumulative, not bands). No P&L per window is given: a table of P&L by cutoff invites choosing the best cutoff. The six windows are a fixed round ladder from 10 minutes to a day; the author had seen the counts when choosing them. `late_entry_window_s` (default 3,600) must be a ladder value (D-76); `hits[]`, the counts, the shares and the record's P&L all follow it, `window_s` names it, and `provisional` is always true. Limitation: choosing another value gives another P&L, so the record must not be quoted without its window.

**Set margin** (replaces the locked edge of the first three passes, D-86). Nothing here is a locked-in or arbitrage profit: lots have no identity, legs are bought at different times, and unmatched shares win or lose on their own. The figure is bookkeeping, always labelled `margin_basis = 'bookkeeping_at_dearest_lots_not_locked_in_or_arbitrage_profit'`, shown after the market's net P&L and never called an edge, an arbitrage or a lock-in. Per market with a known token list:

- **Cut.** Rows before the first row that is either a REDEEM that burned shares or later than `close_ts` (`ts > close_ts`; a row in the closing second counts; no close cut when `close_ts` is null).
- **Lots** of outcome `i`: every BUY before the cut (`Q`, `U`) and, for every SPLIT before it, `Q` shares at that outcome's part of `U` (§3.3).
- Null throughout unless every outcome of the list was **bought** before the cut (a split alone is not a purchase of both sides).
- `sets_merged` = Σ over MERGE rows before the cut that were covered in full of `min(Q, U)`. `sets_held` = `min_i max(0, S_i at the cut − shares of i sold after it)`: a set broken by a later sale does not count.
- `sets_counted` = `sets_merged`, plus `sets_held` if the payout is known and `close_ts` is not null. On any other market held sets are **reported as held and have no margin**.
- `sets_cost_dearest_lots` = Σ_i of the cost of the **dearest** `sets_counted` shares among the lots of outcome `i`: lots by price `U / Q` descending (ledger order on a tie), whole lots and then part of one, each `ceil(U × taken / Q)`. `set_margin_dearest_lots = sets_counted − sets_cost_dearest_lots`. Both, and `sets_counted`, are null when `sets_counted` would be 0.

Why the dearest lots and not the average: an average mixes in lots bought after a loss was already made. With 100 Yes at $90 and 100 No at $50, then 300 Yes for $15, average cost shows +$23.75 in a market that loses $55; selling the Yes for $20 and buying it back shows +$30 where the market loses $40, under first-in and last-in orders too. Whatever bought lots are assigned to the sets, they cost no more than the dearest ones, so for bought shares the margin is not above that of any assignment. With splits it also rests on the equal allocation of §3.3. It is a low figure by design and can be negative where a set was in fact bought cheaply.

**Limitation that the label cannot remove**: a positive margin says nothing about the market's result. On 0xb994 two hits have a margin of $1,690.83 and a net loss of $844.00 [V, scratch prototype], because the unmatched shares lost. `n_net_loss` counts such hits. On the main wallet: 136 hits, margin $255.50, net P&L $4,068.22; on 0x6742: 1 hit, $155.94 [V, scratch prototype]. Fixture [127] holds five histories in which the earlier rules showed a profit that the market did not make.

Null wallet: [c2] (all five return zero hits), [c3], [c4].

#### 5.5.11 Observations (Phase 1: arbitrage detection)

- **(a) `set_purchases`**: `{n_markets, markets[], net_pnl_micro, n_pnl_null, n_net_loss, gross_cost_micro, sets_counted_micro, sets_cost_dearest_lots_micro, set_margin_dearest_lots_micro, margin_basis, n_markets_sets_not_counted, sets_held_not_counted_micro}`: the first ten over the hits of `sets_bought_below_one`, net P&L first; the last two over the eligible markets with `sets_held > 0` that are not counted (open, or close unknown), without any margin. [77, 108, 127]
- **(b) `neg_risk_sets`**: `{status: 'not_computed', reason: 'event_market_list_not_synced', n_neg_risk_markets, n_neg_risk_markets_excluded, n_excluded_by_conversion, n_neg_risk_events, n_without_neg_risk_market_id}`. Over the markets of `M` with `markets.neg_risk = 1` (unknown `neg_risk` is not counted): all of them; those not in `E` **for any reason**; those flagged `conversion_unmapped`; the distinct non-null `neg_risk_market_id` (not `event_id`), excluded markets included; those with a null one [82, 96]. **Can be reported**: these counts. **Cannot**: whether a set was complete, its cost or its edge, because a set is one Yes of *every* market of the event and the stored data holds only the markets the wallet touched (0 of 95 stored neg-risk payloads of the main wallet list the event's markets [V]); and for a converting wallet the affected events are excluded entirely, the received Yes shares having no row. Partial sums (two Yes for $0.80) are not reported: they say nothing about a set. Each single neg-risk market is still judged by (a). [82, 96]
- **(c) `late_sub_payout_buys`**: BUY rows of `E` in markets with a known `split` payout and a non-null `close_ts`, with `U < val(Q, payout of the token)` (strict) and `ts ≥ close_ts − late_sub_payout_window` (later than the close included; `n_rows_after_close` counts `ts > close_ts`, so a row in the closing second is not after it [88]). `{interpretation, window_s, n_rows, n_rows_after_close, n_markets, markets[], cost_micro, payout_value_micro, payout_minus_cost_micro, buy_cash_micro, share_of_buy_cash, n_not_evaluable, selected_on_outcome, n_markets_with_sells, lead_time_s, by_window}`. `interpretation` is always `'timing_observation_not_proof_of_knowledge'`, and no text may go further: the stored data has no time at which the outcome became public, `close_ts` is when the market was closed, and others could trade at the same prices. No net P&L is in this record (removed). `buy_cash` = BUY cash of `E`, null when no eligible market has a BUY. Not evaluable: markets with buys whose payout is unknown, or in a split market an unknown close or token index; a one-winner market is judged (never a row) whatever its close [88]. The rows are chosen by the settlement like the hits of `sub_payout_split_buying`: `selected_on_outcome = true`, `payout_minus_cost` is hindsight and not an edge, is not shown beside net P&L, and includes rows whose shares were sold later (`n_markets_with_sells` markets have a SELL). The count follows the window (main wallet: 677, 2,800 and 4,059 rows at 30 minutes, 1 and 2 hours [V]), so it is shown with `lead_time_s` (of `close_ts − ts` over all rows below the payout in judged split markets, whatever the window) and `by_window`: `{window_s, n_rows, n_markets, cost_micro}` for each ladder value, cumulative, without payout or difference. `late_sub_payout_window_s` itself is not limited to the ladder. [81], [86], [88]

#### 5.5.12 Exposure

Over `E` with status `open` or `payout_unknown`: `{n, open_cost_micro, unrealized_pnl_micro, n_null}` as `total`, `by_category` (object) and `by_event` (list by `event_key`). Each sums to the total. Settled, unredeemed shares are results, not exposure. [83]

#### 5.5.13 Statistical statements

- The unit of any statement about skill or persistence is the **event group**. `statistics = {unit: 'event_group', n_event_groups (decided groups), min_event_groups, sufficient, suppressed[]}`.
- `suppressed` lists, ascending, what was withheld for thin data. A statement with no data is not in it: no dated event (for the three persistence statements), no decided group (for the interval); it has the same members as the statements of §5.5.15 [124, 133]: `best_month_share`, `event_group_interval`, `rolling_30d_summary`, `split_half_comparison`. In the engine output counts, P&L and dates are facts and are never withheld, apart from the tallies of the rolling summary (§5.5.8). What may be read by a person or an AI is narrower: §5.5.15.
- The market-level Wilson interval of §5.4 stays in the output (3b) but treats the markets of one event as independent; it must not be used for a claim, and not shown without the group figure when `sufficient` is false.
- No p-value, edge, forecast or annualised return is computed. Nothing here corrects for the number of patterns looked at.

#### 5.5.14 Deferred: not computable from stored data

| Item | Why |
|---|---|
| Mark-to-market drawdown, daily equity | price history is not synced |
| Entry against the mid, slippage, stale quotes, who was on the other side | order-book history does not exist |
| Entry against public information | no timestamped external source |
| Neg-risk set arbitrage | event market list not synced; conversions unmapped |
| Size against market volume at entry | only lifetime volume at fetch time is stored |
| Share of bankroll, ROI on deposits | deposits are not known to be complete |
| Share-weighted FIFO holding period | needs lot state the ledger does not keep |
| Gross-of-fee entry price | the row's `price` is not reliable enough |
| Concentration by event and by category (§5.4) | no separate top-k is emitted; `event_groups.groups[]` and `by_category` carry the amounts |
| Exit price distribution | not asked for in the MVP; per-market value only |

Validation: the 3c fixtures; the identities of §5.5.3, §5.5.5 and §5.5.12 on every wallet; the Quant Auditor's replay. Checked so far with a scratch prototype (not the engine, and written by the author of this spec, so it is not an independent check).

#### 5.5.15 Display form (`presentAnalytics`)

Rule (user, D-84): when a statement is withheld for thin data, the numbers it can be recomputed from are withheld too from anything a person or an AI reads, and kept in the stored output. **What is specified here does less than that rule asks**: it removes the ingredients that sit in the statement's own record, and several statements can still be recomputed exactly from other displayed figures (table below).  `presentAnalytics(analytics)` is a pure function that returns a copy of `analytics` in which those fields are null, plus `withheld`, the list of their paths. The input is not changed. **All screens, the CLI, the API and the AI tools read only the display form**, never `analytics` of the stored output.

- `withheld` is a list of paths below `analytics` (`a.b[0].c`), ascending by code unit, without repeats. A null whose path is in the list is **withheld**; a null whose path is not in it means **no data**. `status`, `reason`, `interval_reason` and `roi_reason` always stay and say why. `[]` when nothing is withheld, and then the rest is identical to the input [121].
- Two kinds of path are listed: the statement's own fields (null in the engine output already), and fields that had a value and are replaced by null here. A field that is null for lack of data is not listed.
- A statement that has nothing to withhold is left alone: reason `no_events`, no decided group, an empty period, `no_profitable_month` [124, 117]. A one-day span is thin data, not missing data: its comparison is listed, although there are no halves to blank [133].

| Withheld statement | When | Own fields listed | Fields replaced by null | Stay |
|---|---|---|---|---|
| Event-group interval | `interval_reason = 'insufficient_sample'` and `n_decided > 0` | `event_groups.wilson_low`, `wilson_high` | `event_groups.wins`, `losses`, `rate`; the same three of `units.event_group`; `event_groups.groups[i].net_pnl_micro`, `outcome`; `event_groups.largest.by_abs_pnl` (the P&L of a group whose P&L is withheld) | `n_decided`, `n_complete`, `breakeven`, `gross_cost`, `largest.by_markets`, `largest.by_cost` |
| Best-month share | `best_month.status = 'insufficient_sample'`, reason not `no_events` | `best_month.share` | `best_month.month`, `realized_pnl_micro`, `positive_months_pnl_micro` | all counts |
| Rolling summary | `rolling_30d.status = 'insufficient_sample'`, reason not `no_events` | the 12 summary fields | `rolling_30d.windows` (the list becomes null) | `n_windows`, `n_windows_thin`, `span_days` |
| Split-half comparison | `split_half.status = 'insufficient_sample'`, reason not `no_events` | `both_halves_pnl_above_zero` | `first` and `second`, when present: `realized_pnl_micro`, `roi` | days, counts, `disposed_cost_micro` unless the next row applies, `n_shared_event_groups` |
| A period's ROI | `roi_reason = 'insufficient_sample'` with events, in `months[i]`, `first`, `second`, and `windows[i]` while the windows are shown | that `roi` | that `disposed_cost_micro` | the period's P&L and counts |

**Routes that recompute each statement.** The first line of each is what the display form blanks; the others remain readable.

| Statement | Recomputed from | In the display form |
|---|---|---|
| Interval | the tallies of `event_groups` and `units.event_group`, `groups[]` outcomes and P&L, `largest.by_abs_pnl` | blanked |
| | `units.market` (and the wallet's `win_rate`, category, bucket and type tallies summed): **the same numbers** whenever every group has one market, as in 44 of the replayed outputs [Quant Auditor] | open, exact in that case |
| | `analytics.markets[].event_key` with each market's `net_pnl` and status | open, exact |
| | `units.episode`, `units.token` where each group is one of them | open, exact in that case |
| Best-month share | `best_month` figures | blanked |
| | `persistence.months[]`, `attribution.by_month`, `wallet.monthly` | open, exact |
| Rolling summary | `windows[]` | blanked |
| | market rows with settlement times | open, exact |
| | `months[]` | open, approximate; exact for tallies of calendar-month-like windows only by accident |
| Split halves | the halves' P&L and ROI | blanked |
| | `months[]` when the halves meet at a month boundary; the missing half from `drawdown.realized.final_micro` or the wallet's realized P&L less the other | open, exact in that case, else approximate |
| | market rows with settlement times | open, exact |
| A period's ROI | `disposed_cost` of the same record | blanked |
| | `disposed_cost` of the other months or halves, or of `windows[]` still shown, subtracted from the wallet's cost of what was disposed of (gross cost less open cost) | open, exact when one period is missing |
| | market rows | open, exact |

This list is what the author and the blind checks found; it is not shown to be complete. Blanking within a record slows a reader down; it does not stop recomputation, and no text may say that a withheld figure cannot be known.

**For the user, undecided.** (1) Hide monthly and per-market P&L as well when a statement is withheld, which hides facts §5.5.13 calls facts; or (2) drop the blanking of ingredients and only withhold the statements themselves, with their reasons. As specified it already blanks facts of that kind (group tallies and group P&L, the best month and its amount, the halves' P&L) while leaving exact routes open. An AI given `months[]` can still work out a best-month share; a check of its text against the withheld list would catch a stated figure, not a paraphrase.

Fixtures [121] to [124], [126], [133] (`expected.presented`, `expected.presented_identical`).

#### 5.5.16 Readings of §2 to §6 that the blind check found open

Each is what the built engine (version 2) does; the sections themselves were corrected where that was asked for. "Doubt" marks a reading the author would question; none is changed here.

| Case | Reading | Fixture |
|---|---|---|
| Vector of another length than the token list | Payout unknown (§2.4) | `52` |
| `agree` with an unusable vector | Payout unknown everywhere: status `payout_unknown` if held, bucket `payout_unknown` if redeemed, episode open if held. `close_ts` is still the agreed `closed_at` (§5.5.1) and dates the redemption | `52`, [111] |
| Held token without an outcome index, valid vector | Open value null, status `payout_unknown`. **Doubt**: the 3b `episodes` field still ends that episode by the settlement with an unredeemed result of 0; 3c (holding, units) treats it as open and does not use that field's end | `52`, [132] |
| `unredeemed_pnl` of a `payout_unknown` market | 0, and it enters `realized_pnl` as an input of 0. **Doubt**: null would say more plainly that the result is not known; the null `unrealized_pnl` and `net_pnl_complete = false` carry that now | `52` |
| `cash_known_micro` | Plain value; 0 for a market whose only cash is unknown. **Doubt**: in `excluded_cash_known_micro` that 0 is an empty sum | `52` |
| BUY with a token of another condition | Filed under the row's `condition_id`; the token has no outcome index there, so no price and no payout. No flag says so. **Doubt**: a flag would be better | `52`, [132] |
| CONVERSION with NULL `condition_id` | Cannot be shown not to concern an event: every neg-risk market, and every market whose `neg_risk` is unknown, is excluded | `52` |
| Snapshot row with NULL size | No single answer: counted in `n_snapshot_conflict` and in `n_snapshot_null`, compared with nothing, flags nothing (§6.4 does not say) | `52` |
| Market known only from the snapshot | Ledger figures 0, `gross_cost_micro` included. **Doubt**: that 0 is not a cost; 3c reads it as unknown (§5.5.7) | [131] |

## 6. Reconciliation

Run after every engine run; results are stored and shown.

### 6.1 Cash-flow identity (internal; a failure is an engine bug)

For every market without `null_input` / `unmapped_activity`:

```
(I1)  cash_net + cost_open = realized_pnl + unknown_basis_proceeds + unallocated_cash
```

For every market whose `net_pnl` is not null:

```
(I2)  net_pnl = cash_net + open_value
```

For the wallet:

```
(I3)  cash_total = Σ_markets cash_known + unattributed_cash + income + funding_net
(I4)  n_rows = n_rows_applied + n_rows_unmapped
```

All are integer equalities with no tolerance (in (I3) a null aggregate on the right counts as 0). (I2) is the Phase 1 statement "cash in − cash out + mark of remaining inventory = net P&L".

(I3) is only a check if its two sides are computed independently, so they are defined that way (the first version let both come from the ledger, which made it a tautology):

- **Left side, from the raw rows.** `cash_total` is one pass over the wallet's selected `raw_activity` rows that does not go through the ledger: for every row of a mapped type with a non-null `usdc_size_micro`, add `sign(type, side) × usdc_size_micro`, with the signs of the table in §2.2 and nothing else (no token lookup, no balances). `n_rows` is the number of selected rows.
- **Right side, from the engine's outputs.** The markets' `cash_known_micro`, the wallet's `unattributed_cash_micro`, `income_micro` and `funding.net_micro`; `n_rows_applied` is the number of rows the ledger recorded, counted by the ledger as it records them (every row of a mapped type must be recorded exactly once, including zero-share rows, among them the no-op row with zero shares and zero cash, which is counted here although it creates no market; rows with a NULL field; and REDEEM rows that found nothing held), and `n_rows_unmapped` the rows of unmapped types.
- A row dropped, double-applied or filed under two markets by the ledger breaks (I3) or (I4). The engine's tests pin this by fault injection (drop a row, apply a row twice, file a row under two markets).
- **What (I3) and (I4) cannot detect:** a row filed once, under a single wrong market. The wallet's sums are unchanged by it. That error is caught, if at all, by the per-market comparison of §6.2 and the balance check of §6.4, not by an identity.
- The decomposition of the total difference in §6.3 adds up by construction. It is presentation, not a check, and its adding up is no evidence of anything.
- **Unmapped rows are on neither side of (I3).** Their cash has no known sign. It is reported unsigned in `unmapped_cash_abs_micro` with `unmapped_cash_n_null`, and the rows are counted in (I4).

Output: `identity = {holds, n_markets_checked, n_failed, failures[], cash_total_micro, n_rows, n_rows_applied, n_rows_unmapped}`.

### 6.2 Per market against `/v2/positions`

Engine `r_m = realized_pnl + unredeemed_pnl` of each eligible market against the sum of Polymarket's `realized_pnl_micro` over that condition's rows in the latest snapshot (each token's usable figure once; a conflicting token, as defined in §6.3, makes the market `not_comparable`, which is the set `C` of §6.3).

Output: `reconciliation.per_market = {n_compared, n_within_cent, n_within_dollar, others[]}`.

- A market is *compared* when it is eligible and has at least one snapshot row and is not `not_comparable`. `n_within_cent` counts `|diff| ≤ 10,000` micro, `n_within_dollar` counts `|diff| ≤ 1,000,000` (which includes the former).
- `others` lists, ordered by `condition_id`, every compared market beyond $1 and every market that could not be compared, as `{condition_id, engine_micro, polymarket_micro, diff_micro, cause}` (null where a side has no number). For a `not_comparable` market `polymarket_micro` and `diff_micro` are always `null`, even when some of its tokens have a usable figure: a partial sum is not Polymarket's figure for the market. The usable part is reported in `totals.not_comparable.polymarket_micro` and the conflicting tokens in `totals.conflicting_tokens` (§6.3). Causes, first that applies: `no_engine_market` (snapshot rows for a condition the ledger has never seen), `engine_pnl_null` (the engine's market is ineligible), `no_positions_row`, `not_comparable`, `open_position` (shares still held in an open market: Polymarket's realized figure and ours need not cover the same shares), `unredeemed`, `unexplained` (none of the others).

No tolerance is applied to make a difference disappear and no engine number is changed.

Polymarket's figures in the two snapshots are converted from their decimal text exactly; a value with more than six decimals is rounded half up and counted in `reconciliation.inexact_values`.

### 6.3 Totals against `/v2/user-stats.all_time_pnl`

Each line: engine value, Polymarket value, difference; null when either is null.

| Engine | Polymarket |
|---|---|
| `realized_pnl_micro` | `realized_pnl` |
| `fees_estimated_micro` | `−fees_paid` |
| income lines | `maker_rebate`, `taker_rebate`, `reward_income`, `yield_income`, `referral_income` |
| `realized_pnl_micro + income_micro` | `economic_pnl` (informational) |

**The total difference and its decomposition (D-44).** The raw difference on the first line, `total_diff = E − P`, and `total_diff / |P|` are always reported as they are. A single 1% test on that number is not a usable check: it fails for any wallet where Polymarket has booked something the engine cannot (an unvalued position, a market the positions endpoint omits), whatever the quality of the engine's accounting. On the real wallet it is $2,598.14 (1.65%) [V, Quant Auditor]. So the difference is split into six terms that add up to it exactly, each with its markets listed (D-44, D-49). The split adds up by construction: it is a presentation of where the difference sits, not a check.

**Usable Polymarket figure of a token.** A token's snapshot rows give one figure when every row of that token carries the same non-null `realized_pnl_micro`; that figure is taken once. A token whose rows carry different `realized_pnl_micro` values, or any NULL, is a **conflicting token**: it has no usable figure, it is in no sum below, and it is listed in `conflicting_tokens` with the values seen. (This is about `realized_pnl_micro`; agreement of `current_size_micro` is §6.4's separate test.)

```
E      = engine realized_pnl_micro                       (eligible markets; r_m = realized_pnl + unredeemed_pnl)
P      = user-stats all_time_pnl.realized_pnl
P_rows = Σ of the usable figures of all snapshot tokens  (conflicting tokens contribute nothing)
rows_m = Σ of the usable figures of market m's tokens

C      = eligible markets with at least one conflicting token                        (not comparable)
B      = eligible markets with at least one snapshot row and no conflicting token    (comparable)
N      = eligible markets with no snapshot row; N_meta: a `markets` row with metadata_status 'ok';
         N_nometa: every other market of N (metadata_status not 'ok', or no `markets` row at all), so N = N_meta ∪ N_nometa

comparable_diff          = Σ_B r_m − Σ_B rows_m          both sides state a number for the same market
engine_only              = Σ_{N_meta} r_m                engine has a result, Polymarket lists no position
engine_only_no_metadata  = Σ_{N_nometa} r_m              the same, for markets Gamma does not know (combos)
not_comparable           = Σ_C r_m − Σ_C rows_m          engine result against whatever usable rows the market still has
polymarket_only          = P_rows − Σ_B rows_m − Σ_C rows_m     usable rows of markets the engine excluded or never saw
polymarket_unlisted      = P − P_rows                    in Polymarket's total but in no usable row: combos, and the unknown
                                                         true figures of conflicting tokens

total_diff = comparable_diff + engine_only + engine_only_no_metadata + not_comparable − polymarket_only − polymarket_unlisted     (exact)
```

In the identity a term with no market counts as 0; in the output its amount is `null` with `n = 0` (principle 2).

A market in `C` is not in `B`, so it is not in `comparable` and not in the check, and §6.2's `n_compared` equals `comparable.n`. Putting it in `B` with a partial Polymarket figure would make a snapshot inconsistency look like an accounting difference; leaving it out silently would hide it. So it has its own term.

On the real wallet, by the Auditor's replay of these definitions: `comparable_diff` −$24.88 (−24.881716), `engine_only` $623.10 (19 markets with activity and no positions row), `engine_only_no_metadata` $5,733.87 (the redeemed combo market; the unredeemed combo contributes 0 here and appears in `unvalued` with a cost of $2,000), `not_comparable` none, `polymarket_only` none, `polymarket_unlisted` $3,733.95 (Polymarket's combo P&L, which is in user-stats and not in the positions list) [V, Quant Auditor; I have not recomputed them]. The difference between the last two, about $2,000, is the unvalued combo that Polymarket has booked as a loss.

**Required output** (D-49; none of this changes a number). `reconciliation.totals`:

| Field | Content |
|---|---|
| `engine_realized_micro`, `polymarket_realized_micro`, `total_diff_micro`, `total_diff_ratio` | The raw totals and their difference, **first**, never netted or hidden. `total_diff_ratio = total_diff / |P|` (null if `P` is 0 or null) |
| `comparable` | `{n, engine_micro, polymarket_micro, diff_micro, gross_abs_diff_micro, gross_abs_polymarket_micro, n_beyond_cent, n_beyond_dollar}`: net difference `Σ_B (r_m − rows_m)`; **gross** difference `Σ_B |r_m − rows_m|`; `Σ_B |rows_m|`; how many markets of `B` differ by more than $0.01 (10,000 micro) and by more than $1. The markets beyond $1 are listed in `per_market.others` (§6.2). Also `gross_cost_micro` = `Σ_B gross_cost` and `gross_abs_diff_share_of_cost` = `gross_abs_diff / Σ_B gross_cost` (a ratio; null if the cost is 0): the gross difference against the money that went through the compared markets. It is a reported figure, not the test |
| `engine_only`, `engine_only_no_metadata` | `{n, engine_micro, markets[]}` |
| `not_comparable` | `{n, engine_micro, polymarket_micro, markets[]}` (`polymarket_micro` = `Σ_C rows_m`) |
| `conflicting_tokens` | `[{token_id, condition_id, values_micro[]}]`, the distinct values seen in list order, for every conflicting token whether or not its market is eligible |
| `polymarket_only` | `{n, polymarket_micro, markets[]}` |
| `polymarket_unlisted_micro`, `polymarket_combo_micro` | The term, and next to it user-stats `realized_combo_pnl` as Polymarket reports it (null if absent). The engine does not assume they are the same thing |
| `unvalued` | `{n, cost_micro, markets[]}`: eligible markets with a null open value and their cost (money Polymarket may have booked as lost or won while the engine says "unknown") |
| `comparable_market_check` | `{status, gross_abs_diff_micro, limit_micro}` |

`markets[]` are condition ids in ascending order.

**The comparable-market check** (D-44, D-50). It is always called the comparable-market check, in the output, the completeness record and the UI; a pass must never be worded as "reconciled" or "matches Polymarket", because it says nothing about the other five terms.

- Pass when `comparable.gross_abs_diff_micro × 100 ≤ comparable.gross_abs_polymarket_micro`, i.e. the absolute per-market differences add up to at most 1% of the absolute per-market Polymarket figures. `limit_micro = floor(gross_abs_polymarket_micro / 100)`. `not_evaluated` when `B` is empty or the positions snapshot is missing. The check needs only the positions snapshot; it does not use user-stats. Without user-stats, `polymarket_realized_micro`, `total_diff_micro`, `total_diff_ratio`, `polymarket_unlisted_micro` and `polymarket_combo_micro` are `null` and every other term is still computed. Without a positions snapshot nothing is known about what Polymarket lists, so `totals.status` is `not_evaluated` and every snapshot-dependent term (`comparable`, `engine_only`, `engine_only_no_metadata`, `not_comparable`, `polymarket_only`, `polymarket_rows_micro`, `polymarket_unlisted_micro`) has `null` counts and amounts and an empty market list; no market is filed as `engine_only` (D-55; found by the Quant Auditor in the engine comparison). With a snapshot `totals.status` is `evaluated`.
- `B` includes markets that are still open and markets with unredeemed shares. A difference that §6.2 attributes to `open_position` or `unredeemed` therefore counts against the check. That is intended for now: they are same-market differences, and dropping markets from `B` by the kind of difference they show would be choosing the sample by its result. It is also a known weakness: if Polymarket's `realized_pnl` does not include an unredeemed result that the engine counts as realized, a wallet with large unredeemed positions fails for a reason of definition, not of arithmetic. The test wallet cannot show which it is (its only unredeemed shares are four dust positions), so the per-market causes are listed for reading a failure, and whether those two causes should leave `B` is an open question (D-54).
- Why only `B`: only where both sides give a number for the same market is a difference evidence about the engine's accounting. The other terms are differences of coverage: facts to show with their markets, not errors to tolerate.
- Why gross on both sides (this replaces the net test of the second pass, `|comparable_diff| × 100 ≤ |Σ_B rows_m|`). The net test had two weaknesses, both pointed out by the Auditor. (1) Netting hides offsetting errors: +$3 on one market and −$3 on another passed as $0. (2) Its limit was 1% of a net P&L, which tends to 0 for a wallet whose wins and losses cancel, so a trader who broke even would fail on a one-cent difference while a large net winner would pass with thousands. Gross amounts on both sides remove both: errors cannot cancel, and the limit follows the amount of P&L being compared, not its sign. No floor is added: when every Polymarket figure in `B` is 0 the limit is 0 and the check passes only if every engine figure is 0 too, which is the right answer.
- On the real wallet the net difference is −$24.88 and the gross $100.43 [V, Quant Auditor]; both are far inside 1% under either test, so this choice does not decide that wallet's result.
- Limitation of the scale (Quant Auditor; D-54): the limit follows the size of Polymarket's P&L over `B`, not the money compared. With all figures at 0 the limit is 0; with tiny figures cent-level noise fails; and the real wallet, which passes with a gross difference of $100.43 against a limit of $1,607.27, would fail with the same $100.43 if the gross P&L over `B` were under $10,043, although most of that $100.43 is small differences on Polymarket's side that nobody has explained. Against the money that went through those markets the same difference is 0.0037% (`gross_abs_diff_share_of_cost`), which is why that figure is reported next to the test. No floor is added and the test is not changed here: choosing between this test as it is, a second scale based on cost, or an `insufficient_evidence` status for small samples is the user's decision.
- Limitations, to be shown with the result: the 1% is a choice [P]; a per-market error smaller than the tolerance in total is not flagged (the per-market counts beyond $0.01 and $1 are there for that); the check covers only markets present on both sides, so a wallet with few of them passes on little evidence (`comparable.n` is shown next to it).

Fixtures `44` (the split) and `47` (conflicting tokens; offsetting errors that the net test would pass).

Discovery figures, to be reproduced by the engine and the Auditor, not relied on: 731 of 843 closed markets within $0.01 and 800 within $1; total $598 (0.4%) apart, $615 of it from 19 markets with activity but no positions row.

### 6.4 Share balances against the positions snapshot (D-37)

For each token that has a ledger entry with a non-null balance `S`, and each snapshot token with a non-zero size (ledger balance 0 if the ledger has never seen it): the snapshot size is defined below. Output: `balance_check = {status: 'pass' | 'fail' | 'not_evaluated', n_tokens, n_match, n_worthless_residual, n_not_comparable, n_snapshot_conflict, n_mismatch, mismatches: [{token_id, ledger_micro, snapshot_micro, direction}]}`.

**Precedence.** Each token gets exactly one outcome, the first that applies in this order, whatever the order of the paragraphs below: (1) not in `outcome_tokens` → `not_comparable`, even when its ledger balance is 0 and it is absent from the snapshot; (2) its snapshot rows disagree on size → `n_snapshot_conflict`; (3) `0 ≤ S − snapshot ≤ 99` → match; (4) `worthless_residual`; (5) mismatch. Reason for (1) before (3): the positions endpoint does not list such tokens at all, so "ledger 0, snapshot absent" is not an observation that the two agree, and counting it as a match would report evidence that does not exist. `n_tokens` is the sum of the five counts.

**Snapshot size of a token** (D-46). The three lists overlap: on other wallets every `redeemable_lost` row repeats a row of the default list [V, `DATA_SOURCES.md`]. So the lists are never summed. If the token is in no list, the size is 0. If it is in one list, or in several with the same `current_size_micro`, the size is that value, once. If its rows disagree, the lists were read at different moments and the snapshot has no single answer: the token is counted in `n_snapshot_conflict`, is not compared, and flags nothing. The same "each token once" rule applies to `realized_pnl_micro` in §6.2 and §6.3.

- **Match: `0 ≤ S − snapshot ≤ 99` micro-shares.** The snapshot's sizes are truncated to four decimals: all 949 real sizes are multiples of 100 micro-shares, and the four dust positions read 4,646 / 6,350 / 36,695 / 5,000 in the ledger against 4,600 / 6,300 / 36,600 / 5,000 in the snapshot [V]. The pair 6,350 → 6,300 shows it is truncation and not rounding (rounding would give 6,400). Truncation can only make the snapshot smaller, by at most 99, so the test is one-sided and exact rather than a symmetric tolerance of 100: a snapshot larger than the ledger by a single micro-share is not explained by truncation and is a mismatch. (Real maximum observed: 95.)
- `S` larger, the token's settled payout is exactly 0 and the token is not in the snapshot → `worthless_residual`: counted, not a mismatch. A loser redeemed on-chain with no row and a loser never redeemed are worth the same $0, so no P&L figure can differ.
- A token that is not in `outcome_tokens` (unknown to Gamma, i.e. the combo markets) → `not_comparable`: counted in `n_not_comparable`, not a mismatch. `/v2/positions` does not list these tokens at all: both combo tokens of the real wallet have no row in any list, including the one whose whole history (ten buys, one redemption of exactly the shares bought) is in the activity [V]. Their absence therefore says nothing about the balance. Combo positions are documented under `/v2/positions/combos`, which is not synced [D].
- Otherwise → the market is flagged `balance_mismatch` (ineligible, grade capped at C), with direction `ledger_larger` (a transfer out or an unrecorded disposal is suspected) or `snapshot_larger` (a transfer in or a missing acquisition).
- A snapshot token with a non-zero size whose market has no ledger row at all (shares held, no activity) is a `snapshot_larger` mismatch like any other. Its condition becomes a market in the engine's output with all ledger figures 0, the flag `balance_mismatch` and status `closed` (the ledger is flat); it counts in `n_markets` and `n_excluded`, and contributes 0 to `excluded_cash_known_micro`. A snapshot row with size 0 creates no market.
- No snapshot → the check is `not_evaluated` and flags nothing.

On the real wallet a replay under these rules gives no negative balance on any token, both open tokens equal to the snapshot (281,000 shares each), the four dust positions matched within the tolerance, and two `not_comparable` balances, the two combo tokens: the redeemed one (ledger balance 0) and 8,549.055691 shares of the other, bought for $2,000 and never redeemed, with no metadata, no price and no settlement (981 match and 2 not comparable by the Auditor's replay under the precedence above [V, Quant Auditor]). The engine will report the second market as unvalued (`no_price`, `metadata_missing`), not as a $2,000 loss, although Polymarket's `realized_combo_pnl` implies it lost [V]. That difference belongs in the reconciliation report (§6.2, §6.3), not in a rule.

Later, optional: reconcile against on-chain ERC-1155 balances, which is the only explicit source for transfers.

## 7. Completeness grading

- **A**: activity fully paged; no unexplained inventory; balances match the positions snapshot (§6.4); cash-flow identity holds; the comparable-market check passes (§6.3 `comparable_market_check`: gross per-market differences within 1% of gross Polymarket figures over the comparable markets; stored under the completeness check id `reconciliation_total`, whose label must read "comparable-market check").
- **B**: as A, but some markets lack metadata, a price or a confirmed payout (`metadata_missing`, `no_price`, `payout_unknown`, `redeem_unverified`), a REDEEM contradicts its payout (`redeem_cash_mismatch`, `redeem_shape_unverified`), or an income or funding row has unknown cash. All listed. A stale price alone does not lower the grade.
- **C**: any ineligible market (§3.4), an unmapped activity type, an unattributed row or a row without a wallet. Affected markets are excluded from totals and rate metrics and listed.
- **D**: sync incomplete or interrupted, or an internal check failed (below). No figure is shown anywhere.

The engine reports `grade_cap` (`'C'`, `'B'` or `null`) and `grade_reasons`; the stored grade is assigned by the completeness module (D-24).

`grade_reasons` is a closed list, emitted in this order, each at most once (`research/engine/metrics.js`):

| Cap | Reason | When |
|---|---|---|
| C | `ineligible_markets` | any ineligible market |
| C | `unmapped_activity` | any row of an unmapped type |
| C | `unattributed_rows` | any unattributed row |
| C | `rows_without_wallet` | any row of the asked feed without a wallet |
| B | `metadata_missing`, `no_price`, `payout_unknown`, `redeem_unverified`, `redeem_cash_mismatch`, `redeem_shape_unverified` | any market, eligible or not, with that flag |
| B | `income_cash_unknown`, `funding_cash_unknown` | any income, funding row with unknown cash |

`grade_cap` is `'C'` with any C reason, else `'B'` with any B reason, else `null`. All reasons are listed whatever the cap.

**The internal check is level D** (D-74). `cash_flow_identity` fails when the identities do not hold or the engine does not finish: the wallet is grade D, every figure is withheld everywhere, the display reads "Withheld: internal check failed", and the failure is logged. It always means a defect in our code, so no figure can be trusted. This replaces the B ceiling that D-73 described. A missing identity result counts as failed.

**Sync incomplete.** A wallet whose latest sync run is unfinished or failed, or whose latest completeness grade is D, shows no figures, earlier ones included: "Withheld: sync incomplete" (D-85; `research/engine/store.js`). When both apply the internal-check message is the one shown. The stored engine output is kept for debugging and is not served.

**The comparable-market check is level A and is not in `grade_cap`.** It reaches the grade only through the completeness module (`reconciliation_total`): a failed A-level check means not A, so the best letter left is **B**; alone it gives B, never C, and the engine's `grade_cap` can be `null` at the same time. A check that is `not_evaluated` is not a failure: it leaves the ceiling as it is and the wallet without a letter (`grade = null`).

## 8. Edge cases

| Case | Handling | Fixture |
|---|---|---|
| Partial exits, repeated entries | WAC §3.2; episodes split at flat | `04`, `05`, `31`, `37` |
| Rounding direction; win/loss boundary | Floor in `cost_out` and `p_cov`; inclusive one-cent boundary | `37`, `38`, `39` |
| Zero-share rows; redemption with nothing held | §2.2, §2.3 rule 4: `unallocated_cash`, ineligible | `40`, `41` |
| Dust left after selling out | `dust_carried`, bucket `exited` §4.1 | `45` |
| Peak capital with parked full sets and unvalued positions | §5.4 | `43` |
| Reconciliation totals | Decomposition §6.3 | `44` |
| Splits and merges | Equal allocation §3.3; full sets valued at $1 | `07`, `08`, `09` |
| Redemptions | Three shapes §2.3 | `01`-`03`, `10`-`12`, `33`, `35`, `36` |
| Resolved, not redeemed | Valued at the `agree` payout, `unredeemed`, counted as realized | `13`, `14`, `34` |
| $0.50 and other even splits; canceled markets | Payout from the settlement; win or loss by P&L sign | `03`, `23` |
| Settlement not confirmed | Payout unknown, never Gamma's vector | `24`, `25` |
| Fees | Cash basis; estimate shown separately | `26` |
| Rebates, rewards, yield | Income lines | `27` |
| Deposits, withdrawals, tips | Funding, excluded from P&L | `28` |
| Unresolved positions | Gamma price with its time; `stale_price`; `no_price` | `20`, `21`, `22` |
| Transfer in, missing buy | Unexplained inventory §3.4 | `15`, `16`, `17` |
| Transfer out; snapshot precision, repeated lists, positions with no activity | Balance check §6.4 | `18`, `46` |
| Duplicate records | Every row counts | `19` |
| NULL size or cash | §2.2 | `29`, `30`, `42` |
| Unmapped types, neg-risk conversion | §2.2, §10 | `32` |
| Fills reported after the market closed or after a redemption | Applied in order like any row; the shares become unredeemed inventory or are burned by a later REDEEM. 14 trades after `closed_at` and 8 buys after the market's first REDEEM on the real wallet [V] | `34` |
| Combo markets | No metadata and tokens unknown to Gamma [V]. Trades and token-level redemptions work without metadata. Shares still held have no price and no payout: open value `null`, `metadata_missing` | `22` |
| Markets with three or more outcomes | Same rules; not present in real data so far [A] | `09` |

## 9. Verdict on the existing win-rate and hidden-loss logic (`lib/trader-stats.js:256-332`)

Unchanged from Phase 1. The idea is right: closed-tab win rates overstate skill because losers that were never redeemed stay out of the closed list. The implementation is replaced, not extended:

1. It is built on `/v2/positions`, which verifiably omits some markets.
2. `num()` converts missing fields to 0 (line 28).
3. Redeemable positions count as wins only at price ≥ 0.99 and losses at ≤ 0.01 (lines 271-273); a market resolved 50-50 sits in `pending` forever.
4. It counts tokens, not markets.
5. Positions with zero or unknown cost are dropped without being counted (line 270).
6. No confidence interval.

It stays in place for the public Vercel page until the new engine passes Phase 3 (D-11).

## 10. Neg-risk CONVERSION (D-38, D-47)

What is known (row shape from `DATA_SOURCES.md` "Neg-risk conversions and transfers": 77 real rows on 4 other wallets, read through the API by another agent; I have not seen the rows myself):

- A conversion turns a No position in one outcome of a neg-risk event into a Yes position in every other outcome of that event [D: `docs.polymarket.com/developers/neg-risk/overview`]. That page does not say how much collateral is released.
- **Row shape [V on 77 rows]:** `condition_id` is the event's `negRiskMarketID`, **not a market**; `token_id` and `side` are empty (stored NULL); `outcome_index` 999; `price` 0; `size` is the shares converted per position. Each row is alone in its transaction.
- **The row does not say which No positions were given up or which Yes positions were received, and the Yes shares received have no activity row at all [V].** So the share effect of a conversion cannot be rebuilt from the activity feed, by any rule.
- `usdc_size` = (k − 1) × `size`, where k is the number of No positions converted [inferred from one worked example; `usdc_size / size` was 0, 1 or 2 on every row]. It is collateral released to the wallet, so it can be non-zero cash.
- The test wallet has 95 neg-risk markets and no CONVERSION row [V].

Rule for 3b: **CONVERSION stays unmapped**, now because the feed does not carry the information, not because the shape is unknown.

- No ledger entry, no shares, no cash booked. The row counts in `unmapped_types.CONVERSION` and its `usdc_size` in `unmapped_cash_abs_micro` (§2.2). That cash is real money the wallet received and no P&L figure contains it; it stays outside because its sign and meaning rest on one example and because the positions it belongs to are excluded anyway.
- **The row's `condition_id` never creates a market** and is not looked up as one. (The general rule "an unmapped row that names a market makes that market unknown" does not apply: it names an event.)
- **Which markets are excluded.** Every market of the wallet that belongs to the row's event, or cannot be shown not to: `markets.neg_risk_market_id` equal to the row's `condition_id`; or `markets.neg_risk = 1` with `neg_risk_market_id` NULL; or `markets.neg_risk` NULL (no metadata, so membership is unknown). They are flagged `conversion_unmapped` and are ineligible. This is decided once, over all the wallet's markets at the end of the run, so a market the wallet first touches after the conversion (for example by selling Yes shares it received) is included. Neg-risk markets of other events and markets that are not neg-risk are unaffected.
- The wallet is capped at C.
- Expected side effect, not a separate rule: sales or redemptions of converted-in Yes shares appear as unexplained inventory (§3.4) inside markets that are already excluded.

Intended accounting, only possible with a source that names the legs (chain logs; not in scope): the Yes tokens received carry the cost of the No tokens given up, less the collateral received, allocated equally across the tokens received and flagged `basis_allocated`.

Neg-risk markets without conversions need no special rule: trades, splits, merges and redemptions on them (137 / 15 / 13 / 90 rows on the real wallet) have the same shapes as on other markets [V].

## 11. Validation

- `research/engine/fixtures/`: one JSON file per scenario with hand-computed expected values and the working; three small wallet fixtures for the metric set. Format in its `README.md`.
- 3a review: the Quant Auditor replayed the first 39 fixtures from the spec alone and agreed with all of them, then found the gaps closed by D-41 to D-48 and fixtures `37` to `46` (rounding not pinned while partly open, zero-share rows, redemptions with nothing held, mixed bases in the peak-capital ROI, the reconciliation total, dust in the settlement buckets, a tautological (I3), empty sums reading as zero).
- Acceptance for 3b (plan §14): every fixture exact to the micro-dollar; identities (I1) to (I4) on every fixture and on the test wallet; test-wallet agreement with `/v2/positions` at least as good as discovery with every other difference categorised; the Auditor's from-scratch recomputation agrees.
- Checked against real rows in 3a (replay scripts kept outside the repo): the type table, the three REDEEM shapes and their cash arithmetic, no negative balances, end balances against the snapshot, the fee-estimate total.
- Not verified, because the test wallet has no example: a REDEEM row of a losing token beyond two rows; an index-only REDEEM on a payout other than 1; a market-level REDEEM in a one-winner market; `unconfirmed` or `conflict` settlements; any NULL `size` or `usdc_size`; any zero-share row; REFERRAL_REWARD; the Protocol V2 types (CONVERSION rows were examined on other wallets, not by this engine); markets with three or more outcomes; a transfer in or out; a merged multi-wallet feed.

## 12. Changes from the Phase 1 proposal

| Phase 1 said | Now | Why |
|---|---|---|
| REDEEM burns "−(all held) on the redeemed token"; "`size` on the row is shares burned" | Both, by shape: token-level rows burn `size`; rows without a token burn all held and `size` is not read | `size` is cash on the 52 market-level rows [V] |
| SPLIT cost allocated by mid price at the split time when available | Always equal | No price history is synced; the row's own `price` is a constant |
| "Market-level P&L does not depend on the split allocation" | True of net P&L and of realized P&L once flat or settled; not of the realized/unrealized division while partly open | Worked example in fixture `07` |
| Mark from "last CLOB mid/last trade" | Gamma `outcomePrices` stored with the market, as of `fetched_at` | It is the only price that is synced |
| Negative running balances | Balances never go negative; the uncovered part of a disposal is tracked separately | A later buy must not cancel an earlier shortfall |
| `basis_unknown` positions "excluded from ROI and win rate" | Excluded from every total as well, with their cash reported | Their net P&L is unknown, so a total including them would state an unknown as a number |
| Breakeven `|P&L| < $0.01` | Same threshold, stated exactly: win at ≥ +10,000 micro, loss at ≤ −10,000 | — |
| Income "attributed to a market if the row names one" | Never part of market P&L | No real row names one; keeps the market identity exact |
| A third ROI on net deposits | Not computed | Deposits are not known to be complete |
