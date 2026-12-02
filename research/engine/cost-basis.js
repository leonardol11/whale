// Weighted average cost per (wallet, token), cash basis (QUANT_METHODOLOGY §3.1,
// §3.2 the exact rule, §3.4 unexplained inventory; D-30, D-32, D-41).
//
// Token state: S shares, C total cost of the shares held, R realized P&L,
// X unexplained shares, P unknown-basis proceeds. BigInt, or null once unknown.
// No average price is ever stored. Both operations are only ever called with
// q > 0 (zero-share rows are handled by the ledger, §2.2).
import { bmin, floorDiv } from "./decimal.js";

export function newTokenState(tokenId, conditionId) {
  return {
    tokenId, conditionId,
    S: 0n, C: 0n, R: 0n, X: 0n, P: 0n,
    flags: new Set(),
    hasEntry: false,
    carried: false, // burned by a REDEEM disposal (§4.1 settlement bucket)
  };
}

// Every state field unknown from here on (§2.2 NULL size, unmapped activity).
export function nullAll(t) {
  t.S = null; t.C = null; t.R = null; t.X = null; t.P = null;
}

// Acquire q shares for cash c (c null = unknown cash: cost and realized become null, §2.2).
export function acquire(t, q, c) {
  if (q <= 0n) throw new RangeError("acquire called with q <= 0");
  if (t.S === null) return;
  t.S += q;
  if (c === null) {
    t.C = null;
    t.R = null;
  } else if (t.C !== null) {
    t.C += c;
  }
}

// Dispose of q shares for proceeds p (p null = unknown cash).
// -> { covered, uncovered, costOut } (costOut null when unknown)
export function dispose(t, q, p) {
  if (q <= 0n) throw new RangeError("dispose called with q <= 0");
  if (t.S === null) return { covered: null, uncovered: null, costOut: null };
  const covered = bmin(q, t.S);
  const uncovered = q - covered;
  let pCov;
  if (uncovered > 0n) {
    if (p === null) {
      pCov = null;
      t.P = null; // the uncovered shares' proceeds are not known (§2.2)
    } else {
      pCov = floorDiv(p * covered, q);
      if (t.P !== null) t.P += p - pCov;
    }
    if (t.X !== null) t.X += uncovered;
    t.flags.add("unexplained_inventory");
  } else {
    pCov = p;
  }
  let costOut;
  if (covered === 0n) costOut = 0n; // nothing held: S = 0 and C = 0
  else costOut = t.C === null ? null : floorDiv(t.C * covered, t.S);
  if (p === null) {
    t.C = null;
    t.R = null;
  } else {
    if (t.R !== null) t.R = (pCov === null || costOut === null) ? null : t.R + pCov - costOut;
    if (t.C !== null) t.C = costOut === null ? null : t.C - costOut;
  }
  t.S -= covered;
  // Invariants of §3.2: S = 0 implies C = 0, and C >= 0.
  if (t.C !== null && (t.C < 0n || (t.S === 0n && t.C !== 0n))) throw new Error(`cost basis invariant broken on token ${t.tokenId}`);
  return { covered, uncovered, costOut };
}
