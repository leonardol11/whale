// Builds the engine input for one wallet from the research database
// (QUANT_METHODOLOGY §2.1 inputs; schema in research/db/migrations 001-003).
// Read only: every statement here is a SELECT. `as_of` is supplied by the
// caller; the loader never reads a clock.
//
// Rows: raw_activity where proxy_wallet = w (every feed; the engine picks one
// feed, §2.1), plus rows with a NULL proxy_wallet from the feed query_wallet = w
// (counted, never applied). Returned in ledger order within each feed: stream
// 'activity' by seq, then 'activity_tip' by seq.
// Reference data: the markets, outcome tokens and settlements of every
// condition the rows or the snapshot name, plus the conditions of every token
// they name.
// Reconciliation inputs: the wallet's latest positions snapshot and latest
// user-stats snapshot (null when none).

const ACTIVITY_SQL = `
  SELECT id AS raw_id, query_wallet, stream, seq, proxy_wallet, ts, type, side, condition_id, token_id, outcome_index,
         size_micro, usdc_size_micro, price, dup_ordinal, sync_run_id
  FROM raw_activity
  WHERE proxy_wallet = ?1 OR (proxy_wallet IS NULL AND query_wallet = ?1)
  ORDER BY query_wallet, CASE stream WHEN 'activity' THEN 0 WHEN 'activity_tip' THEN 1 ELSE 2 END, stream, seq`;

const inList = ids => JSON.stringify([...ids]);

// JSON.parse reads a number as a double, which silently drops digits beyond
// about 17 significant ones. Polymarket's figures must be converted from their
// decimal text (QUANT_METHODOLOGY §6.2), so every bare number token in the
// stored payload is turned into a string of the same characters before parsing.
// Text inside JSON strings is left alone.
export function parseKeepingNumberText(json) {
  let out = "";
  let i = 0;
  const n = json.length;
  while (i < n) {
    const c = json[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && json[j] !== '"') j += json[j] === "\\" ? 2 : 1;
      out += json.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i + 1;
      while (j < n && /[0-9.eE+-]/.test(json[j])) j++;
      out += `"${json.slice(i, j)}"`;
      i = j;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out);
}

export function loadEngineInput(db, wallet, { asOf }) {
  if (!Number.isInteger(asOf)) throw new TypeError("asOf must be an integer number of unix seconds");
  const rows = db.query(ACTIVITY_SQL).all(wallet);
  let syncRunId = null;
  const activity = rows.map(r => {
    if (r.sync_run_id !== null && (syncRunId === null || r.sync_run_id > syncRunId)) syncRunId = r.sync_run_id;
    const { sync_run_id, ...rest } = r;
    return rest;
  });

  const posSnap = db.query("SELECT id, sync_run_id FROM snapshots WHERE wallet = ? AND kind = 'positions' ORDER BY id DESC LIMIT 1").get(wallet);
  const statsSnap = db.query("SELECT id, sync_run_id FROM snapshots WHERE wallet = ? AND kind = 'user_stats' ORDER BY id DESC LIMIT 1").get(wallet);
  const positions = posSnap
    ? db.query(`SELECT list, token_id, condition_id, current_size_micro, realized_pnl_micro FROM raw_positions
                WHERE snapshot_id = ? ORDER BY CASE list WHEN 'current' THEN 0 WHEN 'closed' THEN 1 ELSE 2 END, seq`).all(posSnap.id)
    : null;
  const statsRow = statsSnap ? db.query("SELECT payload_json FROM raw_user_stats WHERE snapshot_id = ?").get(statsSnap.id) : null;

  const conditions = new Set();
  const tokenIds = new Set();
  for (const r of activity) {
    if (r.condition_id !== null) conditions.add(r.condition_id);
    if (r.token_id !== null) tokenIds.add(r.token_id);
  }
  for (const r of positions ?? []) {
    if (r.condition_id !== null) conditions.add(r.condition_id);
    if (r.token_id !== null) tokenIds.add(r.token_id);
  }
  for (const t of db.query("SELECT DISTINCT condition_id FROM outcome_tokens WHERE token_id IN (SELECT value FROM json_each(?))").all(inList(tokenIds))) {
    conditions.add(t.condition_id);
  }
  const cids = inList(conditions);
  const markets = db.query(`SELECT condition_id, metadata_status, closed, final, neg_risk, neg_risk_market_id, outcome_prices_json, fetched_at
                            FROM markets WHERE condition_id IN (SELECT value FROM json_each(?)) ORDER BY condition_id`).all(cids);
  const outcomeTokens = db.query(`SELECT token_id, condition_id, outcome_index FROM outcome_tokens
                                  WHERE condition_id IN (SELECT value FROM json_each(?)) ORDER BY condition_id, outcome_index, token_id`).all(cids);
  const settlements = db.query(`SELECT condition_id, status, kind, payouts_json, tokens_payouts_json, closed_at FROM settlements
                                WHERE condition_id IN (SELECT value FROM json_each(?)) ORDER BY condition_id`).all(cids);

  return {
    wallet,
    as_of: asOf,
    activity,
    markets,
    outcome_tokens: outcomeTokens,
    settlements,
    positions_snapshot: positions ? { rows: positions } : null,
    user_stats: statsRow ? parseKeepingNumberText(statsRow.payload_json) : null,
    provenance: {
      sync_run_id: syncRunId,
      positions_snapshot_id: posSnap?.id ?? null,
      user_stats_snapshot_id: statsSnap?.id ?? null,
    },
  };
}
