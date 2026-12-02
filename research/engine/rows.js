// Row selection, order and classification (QUANT_METHODOLOGY §2.1 inputs and
// order, §2.2 the type table).
//
// Rows of wallet w are those with proxy_wallet = w, taken from one feed only:
// the feed with query_wallet = w if it has any, else the lexicographically
// smallest query_wallet. Rows with a NULL proxy_wallet are never applied; they
// are counted only for the feed the user asked for (query_wallet = w). Order is
// stream 'activity' by seq, then stream 'activity_tip' by seq (D-27).

export const INCOME_TYPES = new Set(["MAKER_REBATE", "TAKER_REBATE", "REWARD", "YIELD", "REFERRAL_REWARD"]);

// The fixture defaults, read without copying the row (the input is never
// modified): stream 'activity', proxy_wallet and query_wallet the input wallet.
export const streamOf = r => r.stream ?? "activity";
export const proxyOf = (r, w) => ("proxy_wallet" in r ? r.proxy_wallet : w);
export const feedOf = (r, w) => ("query_wallet" in r ? r.query_wallet : w);

const STREAM_RANK = s => (s === "activity" ? 0 : s === "activity_tip" ? 1 : 2);

// -> { rows (ledger order; the input's own row objects), feed, nRowsWithoutWallet }
export function selectRows(input) {
  const w = input.wallet;
  const all = input.activity ?? [];
  let feed = null;
  let hasOwn = false;
  let nRowsWithoutWallet = 0;
  for (const r of all) {
    const proxy = proxyOf(r, w);
    const q = feedOf(r, w);
    if (proxy === null && q === w) nRowsWithoutWallet++;
    if (proxy !== w) continue;
    if (q === w) hasOwn = true;
    if (feed === null || q < feed) feed = q;
  }
  if (hasOwn) feed = w;
  const rows = feed === null ? [] : all.filter(r => proxyOf(r, w) === w && feedOf(r, w) === feed);
  // Stable sort: stream rank, then stream name (unknown streams last, grouped), then seq.
  rows.sort((a, b) => {
    const sa = streamOf(a);
    const sb = streamOf(b);
    return STREAM_RANK(sa) - STREAM_RANK(sb) || (sa < sb ? -1 : sa > sb ? 1 : 0) || a.seq - b.seq;
  });
  return { rows, feed, nRowsWithoutWallet };
}

// §2.2 -> { kind } with kind one of BUY SELL SPLIT MERGE REDEEM INCOME FUNDING,
// plus `funding` for FUNDING rows (deposit | withdrawal | tip_in | tip_out),
// or { kind: 'UNMAPPED' }.
export function classify(row) {
  switch (row.type) {
    case "TRADE":
      if (row.side === "BUY") return { kind: "BUY" };
      if (row.side === "SELL") return { kind: "SELL" };
      return { kind: "UNMAPPED" };
    case "SPLIT": return { kind: "SPLIT" };
    case "MERGE": return { kind: "MERGE" };
    case "REDEEM": return { kind: "REDEEM" };
    case "DEPOSIT": return { kind: "FUNDING", funding: "deposit" };
    case "WITHDRAWAL": return { kind: "FUNDING", funding: "withdrawal" };
    case "TIP":
      if (row.side === "IN") return { kind: "FUNDING", funding: "tip_in" };
      if (row.side === "OUT") return { kind: "FUNDING", funding: "tip_out" };
      return { kind: "UNMAPPED" };
    default:
      return INCOME_TYPES.has(row.type) ? { kind: "INCOME" } : { kind: "UNMAPPED" };
  }
}
