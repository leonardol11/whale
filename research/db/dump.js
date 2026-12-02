// Deterministic text dump of the synced tables, excluding volatile columns
// (row ids, fetched_at, run ids, bookkeeping timestamps). Two syncs of the same
// data must produce byte-identical dumps.
const TABLES = {
  wallets: { cols: ["address", "name", "pseudonym", "resolved_via"], order: "address" },
  wallet_aliases: { cols: ["query", "address", "resolved_via"], order: "query" },
  raw_activity: {
    cols: ["query_wallet", "stream", "seq", "proxy_wallet", "ts", "type", "condition_id", "token_id", "side", "outcome_index",
      "size_micro", "usdc_size_micro", "price", "tx_hash", "row_hash", "dup_ordinal", "payload_json"],
    order: "query_wallet, stream, seq",
  },
  sync_state: { cols: ["wallet", "stream", "status", "filters_json", "walk_start", "cursor", "last_ts", "oldest_ts", "rows"], order: "wallet, stream" },
  markets: {
    cols: ["condition_id", "metadata_status", "question", "closed", "closed_at", "resolution_status", "payouts_json", "final", "raw_json"],
    order: "condition_id",
  },
  // For live comparisons: open markets keep changing on Gamma (prices, volume), so
  // only the identity and settlement columns are compared.
  markets_stable: {
    from: "markets",
    cols: ["condition_id", "metadata_status", "final", "payouts_json"],
    order: "condition_id",
  },
  outcome_tokens: { cols: ["token_id", "condition_id", "outcome_index", "outcome_label", "payout_raw", "payout_micro"], order: "token_id" },
};

export const FULL = ["wallets", "wallet_aliases", "raw_activity", "sync_state", "markets", "outcome_tokens"];
export const STABLE = ["wallets", "wallet_aliases", "raw_activity", "sync_state", "markets_stable", "outcome_tokens"];

export function dumpTables(db, { tables = FULL } = {}) {
  const out = [];
  for (const name of tables) {
    const { cols, order, from = name } = TABLES[name];
    out.push(`## ${name}`);
    for (const row of db.query(`SELECT ${cols.join(", ")} FROM ${from} ORDER BY ${order}`).values()) {
      out.push(JSON.stringify(row));
    }
  }
  return out.join("\n") + "\n";
}

export function dumpHash(db, opts) {
  return new Bun.CryptoHasher("sha256").update(dumpTables(db, opts)).digest("hex");
}
