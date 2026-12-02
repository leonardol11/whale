// The engine's entry point: input (the fixture `input` shape, or what loader.js
// builds) -> output { engine_version, address, as_of, provenance, tokens,
// markets, wallet, identity, reconciliation }. Pure and deterministic: no I/O,
// no clock, no randomness. The steps, in order, and the spec section each
// implements:
//   selectRows          §2.1 rows of one wallet from one feed, ledger order
//   rawCashTotal        §6.1 left side of (I3), from the raw rows only
//   createLedger/record §2.2, §2.3, §3.2, §3.3, §4 episodes
//   balanceCheck        §6.4 (flags balance_mismatch, adds snapshot-only markets)
//   conversions         §10
//   finalizeMarket      §3.5, §4.1, §3.4 eligibility
//   walletMetrics       §5.2 - §5.4, §7 grade cap
//   checkIdentities     §6.1
//   reconcile           §6.2, §6.3
//
// Amounts are BigInt inside; on output a safe integer becomes a number and a
// value beyond ±(2^53 - 1) stays a BigInt (decimal.js `out`), never rounded.
import { balanceCheck } from "./balance-check.js";
import { out } from "./decimal.js";
import { checkIdentities, rawCashTotal } from "./identities.js";
import { createLedger } from "./ledger.js";
import { applyConversionExclusions, finalizeMarket } from "./markets.js";
import { walletMetrics } from "./metrics.js";
import { reconcile } from "./reconciliation.js";
import { buildReference } from "./reference.js";
import { selectRows } from "./rows.js";
import { ENGINE_VERSION } from "./version.js";

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Deep conversion of BigInt -> output value and Set -> sorted array.
export function toOutput(v) {
  if (typeof v === "bigint") return out(v);
  if (v instanceof Set) return [...v].sort(byId);
  if (Array.isArray(v)) return v.map(toOutput);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = toOutput(x);
    return o;
  }
  return v;
}

function tokenOut(t) {
  return {
    condition_id: t.conditionId,
    shares_micro: t.S, cost_micro: t.C, realized_pnl_micro: t.R,
    unexplained_shares_micro: t.X, unknown_basis_proceeds_micro: t.P,
    flags: t.flags,
  };
}

function marketOut(m) {
  return {
    cash_net_micro: m.cash_net, cash_known_micro: m.cash_known, n_null_cash: m.n_null_cash,
    gross_cost_micro: m.gross_cost, carried_cost_micro: m.carried_cost, cost_open_micro: m.cost_open,
    realized_pnl_micro: m.realized, unknown_basis_proceeds_micro: m.ubp, unallocated_cash_micro: m.unallocated_cash,
    open_value_micro: m.open_value, open_value_source: m.source, open_value_reason: m.reason, stale: m.stale,
    full_set_value_micro: m.full_set_value,
    unredeemed_pnl_micro: m.unredeemed, unrealized_pnl_micro: m.unrealized, net_pnl_micro: m.net,
    status: m.status, outcome: m.outcome, settlement_bucket: m.bucket, eligible: m.eligible, flags: m.flags,
    fees_estimated_micro: m.fees_estimated, fees_n_null: m.fees_n_null,
    episodes: m.episodes === null ? null : m.episodes.map(e => ({
      opened_ts: e.opened_ts, closed_ts: e.closed_ts, ended_by: e.ended_by,
      gross_cost_micro: e.gross, realized_pnl_micro: e.realized, unredeemed_pnl_micro: e.unredeemed,
    })),
  };
}

// Run the ledger over selected rows. Exported so the identities test can call
// the same steps with a tampered row list (fault injection); production code
// goes through runEngine only.
export function runLedger(ref, rows) {
  const ledger = createLedger(ref);
  for (const r of rows) ledger.record(r);
  return ledger;
}

// Everything after the ledger. -> the output object.
export function assemble({ input, ref, sel, raw, ledger }) {
  const asOf = input.as_of;
  const snapshot = input.positions_snapshot ?? null;
  const userStats = input.user_stats ?? null;

  const balance = balanceCheck({ snapshot, ledger, ref });
  applyConversionExclusions(ledger, ref);

  const states = [...ledger.markets.values()];
  const finished = states.map(m => ({ ...finalizeMarket(m, ref, asOf), fromSnapshotOnly: m.fromSnapshotOnly }));
  // finished[i] corresponds to ledger.marketList[i] (market idx used by the peak log).
  const wallet = walletMetrics({ finished, st: ledger.state, peakLog: ledger.state.peak, ref, nRowsWithoutWallet: sel.nRowsWithoutWallet });
  wallet.balance_check = balance;

  const identity = checkIdentities({
    raw, finished,
    unattributed: wallet.unattributed_cash_micro,
    income: wallet.income_micro,
    fundingNet: wallet.funding.net_micro,
    nApplied: ledger.state.nApplied,
    nUnmapped: ledger.state.nUnmapped,
  });
  const reconciliation = reconcile({ finished, wallet, snapshot, userStats, ref });

  const tokens = {};
  const tokenList = [];
  for (const m of states) for (const t of m.tokens.values()) if (t.hasEntry) tokenList.push(t);
  tokenList.sort((a, b) => byId(a.tokenId, b.tokenId) || byId(a.conditionId, b.conditionId));
  for (const t of tokenList) {
    // A token id filed under two conditions (never seen) keeps both, the second keyed id@condition.
    const key = tokens[t.tokenId] ? `${t.tokenId}@${t.conditionId}` : t.tokenId;
    tokens[key] = toOutput(tokenOut(t));
  }
  const markets = {};
  for (const m of [...finished].sort((a, b) => byId(a.condition_id, b.condition_id))) markets[m.condition_id] = toOutput(marketOut(m));

  return {
    engine_version: ENGINE_VERSION,
    address: input.wallet,
    as_of: asOf,
    provenance: input.provenance ?? null,
    tokens,
    markets,
    wallet: toOutput(wallet),
    identity: toOutput({
      holds: identity.holds, n_markets_checked: identity.n_markets_checked, n_failed: identity.n_failed,
      failures: identity.failures, cash_total_micro: identity.cash_total, n_rows: identity.n_rows,
      n_rows_applied: identity.n_rows_applied, n_rows_unmapped: identity.n_rows_unmapped,
    }),
    reconciliation: toOutput(reconciliation),
  };
}

export function runEngine(input) {
  const ref = buildReference(input);
  const sel = selectRows(input);
  const raw = rawCashTotal(sel.rows);
  const ledger = runLedger(ref, sel.rows);
  return assemble({ input, ref, sel, raw, ledger });
}

export { buildReference, selectRows, rawCashTotal };
