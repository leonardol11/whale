// Cash-flow identities (QUANT_METHODOLOGY §6.1, D-48). A failure is an engine bug.
//
// (I1) per market without null_input / unmapped_activity:
//      cash_net + cost_open = realized_pnl + unknown_basis_proceeds + unallocated_cash
// (I2) per market with a non-null net_pnl: net_pnl = cash_net + open_value
// (I3) cash_total = Σ_markets cash_known + unattributed_cash + income + funding_net
// (I4) n_rows = n_rows_applied + n_rows_unmapped
//
// The left side of (I3) is computed here from the raw selected rows with its own
// sign table and nothing else (no ledger, no token lookup), so that the two
// sides are independent.

const RAW_SIGN = {
  "TRADE:BUY": -1n, "TRADE:SELL": 1n, "SPLIT:": -1n, "MERGE:": 1n, "REDEEM:": 1n,
  "MAKER_REBATE:": 1n, "TAKER_REBATE:": 1n, "REWARD:": 1n, "YIELD:": 1n, "REFERRAL_REWARD:": 1n,
  "DEPOSIT:": 1n, "WITHDRAWAL:": -1n, "TIP:IN": 1n, "TIP:OUT": -1n,
};
const SIDED = new Set(["TRADE", "TIP"]);

// -> { cash_total: BigInt, n_rows }
export function rawCashTotal(rows) {
  // Exact: small values are summed as doubles while every partial sum stays
  // below 2^52 (integer addition is exact there) and flushed into a BigInt
  // before that bound; larger values go straight to the BigInt.
  const LIMIT = 2 ** 51;
  let total = 0n;
  let acc = 0;
  for (const r of rows) {
    const sign = RAW_SIGN[`${r.type}:${SIDED.has(r.type) ? r.side : ""}`];
    if (sign === undefined) continue; // unmapped: on neither side
    const u = r.usdc_size_micro;
    if (u === null || u === undefined) continue;
    if (typeof u === "number" && Number.isSafeInteger(u) && Math.abs(u) <= LIMIT) {
      acc += sign === 1n ? u : -u;
      if (Math.abs(acc) > LIMIT) { total += BigInt(acc); acc = 0; }
    } else {
      total += sign * BigInt(u);
    }
  }
  return { cash_total: total + BigInt(acc), n_rows: rows.length };
}

const z = v => v ?? 0n;

// finished: markets (BigInt fields); wallet-level outputs as BigInt|null.
export function checkIdentities({ raw, finished, unattributed, income, fundingNet, nApplied, nUnmapped }) {
  const failures = [];
  let checked = 0;
  for (const m of finished) {
    if (m.flags.has("null_input") || m.flags.has("unmapped_activity")) continue;
    checked++;
    const parts = [m.cash_net, m.cost_open, m.realized, m.ubp, m.unallocated_cash];
    const left = parts[0] === null || parts[1] === null ? null : parts[0] + parts[1];
    const right = parts[2] === null || parts[3] === null || parts[4] === null ? null : parts[2] + parts[3] + parts[4];
    if (left === null || right === null || left !== right) failures.push({ identity: "I1", condition_id: m.condition_id, left, right });
    if (m.net !== null) {
      const r2 = m.cash_net === null || m.open_value === null ? null : m.cash_net + m.open_value;
      if (r2 === null || r2 !== m.net) failures.push({ identity: "I2", condition_id: m.condition_id, left: m.net, right: r2 });
    }
  }
  let right3 = z(unattributed) + z(income) + z(fundingNet);
  for (const m of finished) right3 += m.cash_known;
  if (right3 !== raw.cash_total) failures.push({ identity: "I3", condition_id: null, left: raw.cash_total, right: right3 });
  if (raw.n_rows !== nApplied + nUnmapped) failures.push({ identity: "I4", condition_id: null, left: BigInt(raw.n_rows), right: BigInt(nApplied + nUnmapped) });
  return {
    holds: failures.length === 0,
    n_markets_checked: checked,
    n_failed: failures.length,
    failures,
    cash_total: raw.cash_total,
    n_rows: raw.n_rows,
    n_rows_applied: nApplied,
    n_rows_unmapped: nUnmapped,
  };
}
