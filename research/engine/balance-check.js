// Share balances against the positions snapshot (QUANT_METHODOLOGY §6.4,
// D-37, D-46). The only place a transfer out can be seen.
//
// Snapshot size of a token: never summed across lists; one value when every row
// of the token agrees, otherwise a snapshot conflict (not compared, flags
// nothing). Match is one-sided: 0 <= S - snapshot <= 99 micro-shares.
import { out } from "./decimal.js";

export const BALANCE_TOLERANCE = 99n;

// -> Map token_id -> { size: BigInt | null, conflict: boolean, nullSize: boolean, conditionId }
export function snapshotSizes(snapshot) {
  const by = new Map();
  for (const r of snapshot?.rows ?? []) {
    if (r.token_id == null) continue;
    let e = by.get(r.token_id);
    if (!e) {
      e = { values: [], conditionId: r.condition_id ?? null };
      by.set(r.token_id, e);
    }
    e.values.push(r.current_size_micro === null || r.current_size_micro === undefined ? null : BigInt(r.current_size_micro));
    if (e.conditionId === null && r.condition_id != null) e.conditionId = r.condition_id;
  }
  const res = new Map();
  for (const [tokenId, e] of by) {
    const nullSize = e.values.some(v => v === null);
    const first = e.values[0];
    const conflict = !nullSize && e.values.some(v => v !== first);
    res.set(tokenId, { size: nullSize || conflict ? null : first, conflict, nullSize, conditionId: e.conditionId });
  }
  return res;
}

// ledger: { markets (Map cid -> market state), getMarket(cid) }
// Flags `balance_mismatch` on the markets it finds and creates snapshot-only
// markets through ledger.getMarket. -> the balance_check output object.
export function balanceCheck({ snapshot, ledger, ref }) {
  const res = {
    status: "not_evaluated", n_tokens: 0, n_match: 0, n_worthless_residual: 0, n_not_comparable: 0,
    n_snapshot_conflict: 0, n_snapshot_null: 0, n_mismatch: 0, mismatches: [],
  };
  if (snapshot === null || snapshot === undefined) return res;
  const sizes = snapshotSizes(snapshot);

  // Ledger tokens with a non-null balance (first market wins if a token id were
  // ever filed under two conditions).
  const ledgerTok = new Map();
  for (const m of ledger.markets.values()) {
    for (const t of m.tokens.values()) {
      if (!t.hasEntry || t.S === null || ledgerTok.has(t.tokenId)) continue;
      ledgerTok.set(t.tokenId, t);
    }
  }
  const seenNull = new Set();
  for (const m of ledger.markets.values()) for (const t of m.tokens.values()) if (t.hasEntry && t.S === null) seenNull.add(t.tokenId);

  const ids = new Set(ledgerTok.keys());
  for (const [id, s] of sizes) {
    if (seenNull.has(id) || ids.has(id)) continue;
    // A snapshot token joins the check when it has a non-zero size (a conflicting
    // or NULL token joins when any of its rows is non-zero or unknown).
    if (s.conflict || s.nullSize || s.size !== 0n) ids.add(id);
  }

  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const id of sorted) {
    res.n_tokens++;
    const s = sizes.get(id);
    // Precedence (§6.4): (1) not in outcome_tokens -> not_comparable; (2) the
    // snapshot has no single size -> snapshot conflict; (3) match;
    // (4) worthless_residual; (5) mismatch. n_tokens is the sum of the five.
    if (!ref.tokens.has(id)) { res.n_not_comparable++; continue; }
    // A NULL size is not specified by §6.4; it is read as "no single answer"
    // and counted with the conflicts (n_snapshot_null says how many of them).
    if (s && (s.conflict || s.nullSize)) {
      res.n_snapshot_conflict++;
      if (s.nullSize) res.n_snapshot_null++;
      continue;
    }
    const t = ledgerTok.get(id) ?? null;
    const S = t ? t.S : 0n;
    const snap = s ? s.size : 0n;
    const d = S - snap;
    if (d >= 0n && d <= BALANCE_TOLERANCE) { res.n_match++; continue; }
    const cid = t ? t.conditionId : (ref.tokens.get(id)?.condition_id ?? s?.conditionId ?? null);
    if (d > 0n && !s && cid !== null && ref.tokenPayout(cid, id) === 0n) { res.n_worthless_residual++; continue; }
    res.n_mismatch++;
    res.mismatches.push({ token_id: id, ledger_micro: out(S), snapshot_micro: out(snap), direction: d > 0n ? "ledger_larger" : "snapshot_larger" });
    if (cid !== null) {
      const m = ledger.markets.get(cid) ?? ledger.getMarket(cid);
      if (m.nCash === 0 && m.tokens.size === 0) m.fromSnapshotOnly = true;
      m.flags.add("balance_mismatch");
    }
  }
  res.status = res.n_mismatch > 0 ? "fail" : "pass";
  return res;
}
