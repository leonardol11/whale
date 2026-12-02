// Settlements: one row per market Gamma reports as settled (markets.final = 1),
// with the Gamma payout checked against /v2/tokens.final_price.
//
// Neither source is adjusted to fit the other. When they agree the payout is
// usable; when /v2/tokens has no resolved price the row is 'unconfirmed'; when
// they disagree the row is 'conflict' and both vectors are kept so the
// difference can be reported. A market that is no longer final loses its row.
import { MAX_CONDITIONS_PER_TOKENS_CALL } from "../sources/data-api.js";
import { parseList, resolvedPayouts } from "./market-sync.js";
import { toMicro } from "./wallet-sync.js";

// How long before an 'unconfirmed' or 'conflict' row is checked again.
// /v2/tokens can lag a resolution by about a minute (DATA_SOURCES.md).
export const DEFAULT_RECHECK_SEC = 6 * 3600;

const ONE = 1_000_000;

// /v2/tokens returns one row per token and a market can have tokens in more than
// one module (v1_ctf and binary). The payout of outcome i is taken only if every
// row for i is resolved and all of them give the same price.
// -> { micro: [..] } | { reason }
export function tokensPayouts(rows, outcomeCount) {
  if (!rows.length) return { reason: "no rows from /v2/tokens" };
  const byIndex = new Map();
  for (const r of rows) {
    if (!Number.isInteger(r?.outcome_index) || r.outcome_index < 0) return { reason: "a token row has no valid outcome_index" };
    if (r.resolved !== true) return { reason: "not resolved on /v2/tokens" };
    const m = toMicro(r.final_price);
    if (m.micro == null || !m.exact || m.micro < 0 || m.micro > ONE) return { reason: "a resolved token has no valid final_price" };
    const had = byIndex.get(r.outcome_index);
    if (had !== undefined && had !== m.micro) return { reason: `modules disagree on outcome ${r.outcome_index}` };
    byIndex.set(r.outcome_index, m.micro);
  }
  const micro = [];
  for (let i = 0; i < outcomeCount; i++) {
    if (!byIndex.has(i)) return { reason: `no token row for outcome ${i}` };
    micro.push(byIndex.get(i));
  }
  if (byIndex.size !== outcomeCount) return { reason: "more outcomes on /v2/tokens than on Gamma" };
  return { micro };
}

const sameLabel = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const MAX_DETAIL = 500;

// Compares /v2/tokens rows with Gamma's settlement, row by row.
//   gamma: { micro: [..], tokenIds: [..], labels: [..] } in Gamma's outcome order
// -> { status: 'agree' | 'unconfirmed' | 'conflict', detail }
// - conflict: any resolved row prices its outcome differently from Gamma, or a
//   row's identity (token id, outcome label) sits at a different index than on
//   Gamma. This holds even while other rows are unresolved or modules disagree:
//   a contradiction is never downgraded to 'unconfirmed'.
// - unconfirmed: no contradiction, but not every row is resolved and readable,
//   or an outcome has no row.
// - agree: every row is resolved, aligned and equal to Gamma, every outcome covered.
// Labels are API text: they are compared, never stored in the detail.
export function compareWithTokens(rows, gamma) {
  const n = gamma.micro.length;
  if (!rows.length) return { status: "unconfirmed", detail: "no rows from /v2/tokens" };
  const diffs = [];
  let gap = null;
  const covered = new Set();
  for (const r of rows) {
    const i = r?.outcome_index;
    if (!Number.isInteger(i) || i < 0) {
      gap ??= "a token row has no valid outcome_index";
      continue;
    }
    if (i >= n) {
      gap ??= "more outcomes on /v2/tokens than on Gamma";
      continue;
    }
    if (typeof r.token_id === "string") {
      const at = gamma.tokenIds.indexOf(r.token_id);
      if (at !== -1 && at !== i) diffs.push(`a token is outcome ${at} on Gamma and outcome ${i} on /v2/tokens`);
    }
    if (typeof r.outcome === "string" && typeof gamma.labels[i] === "string" && !sameLabel(r.outcome, gamma.labels[i])) {
      diffs.push(`outcome ${i} has a different label on /v2/tokens`);
    }
    if (r.resolved !== true) {
      gap ??= "not resolved on /v2/tokens";
      continue;
    }
    const m = toMicro(r.final_price);
    if (m.micro == null || !m.exact || m.micro < 0 || m.micro > ONE) {
      gap ??= "a resolved token has no valid final_price";
      continue;
    }
    covered.add(i);
    if (m.micro !== gamma.micro[i]) diffs.push(`outcome ${i}: Gamma ${gamma.micro[i]}, /v2/tokens ${m.micro} (micro-units)`);
  }
  if (diffs.length) return { status: "conflict", detail: [...new Set(diffs)].join("; ").slice(0, MAX_DETAIL) };
  if (gap) return { status: "unconfirmed", detail: gap };
  for (let i = 0; i < n; i++) if (!covered.has(i)) return { status: "unconfirmed", detail: `no token row for outcome ${i}` };
  return { status: "agree", detail: null };
}

function pending(db, { now, recheckSec }) {
  return db.query(`
    SELECT m.condition_id AS id FROM markets m LEFT JOIN settlements s ON s.condition_id = m.condition_id
    WHERE m.final = 1 AND (s.condition_id IS NULL OR s.payouts_json IS NOT m.payouts_json
                           OR (s.status != 'agree' AND s.tokens_checked_at < $stale))
    ORDER BY m.condition_id`).all({ stale: now - recheckSec }).map(r => r.id);
}

export async function syncSettlements({
  db, api, counters, signal, onProgress,
  now = () => Math.floor(Date.now() / 1000), recheckSec = DEFAULT_RECHECK_SEC, batchSize = MAX_CONDITIONS_PER_TOKENS_CALL,
}) {
  const removed = db.query(`DELETE FROM settlements WHERE condition_id IN (SELECT condition_id FROM markets WHERE final = 0)`).run().changes;
  const ids = pending(db, { now: now(), recheckSec });
  const result = { checked: 0, agree: 0, unconfirmed: 0, conflict: 0, removed, batches: 0 };
  const upsert = db.query(`
    INSERT INTO settlements (condition_id, status, kind, payouts_json, tokens_payouts_json, tokens_detail, closed_at, tokens_checked_at, updated_at)
    VALUES ($id, $status, $kind, $payouts_json, $tokens_payouts_json, $tokens_detail, $closed_at, $now, $now)
    ON CONFLICT(condition_id) DO UPDATE SET status = excluded.status, kind = excluded.kind, payouts_json = excluded.payouts_json,
      tokens_payouts_json = excluded.tokens_payouts_json, tokens_detail = excluded.tokens_detail, closed_at = excluded.closed_at,
      tokens_checked_at = excluded.tokens_checked_at, updated_at = excluded.updated_at`);
  const market = db.query("SELECT raw_json, payouts_json, closed_at FROM markets WHERE condition_id = ? AND final = 1");

  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const rows = await api.tokensByConditions(batch, { counters, signal });
    const byCondition = new Map(batch.map(id => [id, []]));
    for (const r of rows) {
      const cid = typeof r?.condition_id === "string" ? r.condition_id.toLowerCase() : null;
      if (cid && byCondition.has(cid)) byCondition.get(cid).push(r);
    }
    db.transaction(() => {
      const t = now();
      for (const id of batch) {
        const m = market.get(id);
        if (!m) continue; // demoted since the list was built
        let gamma = null;
        let raw = null;
        try {
          raw = JSON.parse(m.raw_json);
          gamma = resolvedPayouts(raw);
        } catch {}
        if (!gamma) continue; // not a settlement under the current rule; market-sync withdraws it
        const kind = gamma.micro.some(x => x === ONE) ? "binary" : "split";
        const tokenRows = byCondition.get(id);
        // The single /v2/tokens vector, kept when its modules give one; the status comes from the row-by-row comparison.
        const tokens = tokensPayouts(tokenRows, gamma.micro.length);
        const { status, detail } = compareWithTokens(tokenRows, {
          micro: gamma.micro, tokenIds: parseList(raw.clobTokenIds) ?? [], labels: parseList(raw.outcomes) ?? [],
        });
        upsert.run({
          id, status, kind, payouts_json: m.payouts_json, tokens_payouts_json: tokens.micro ? JSON.stringify(tokens.micro) : null,
          tokens_detail: detail, closed_at: m.closed_at, now: t,
        });
        result.checked++;
        result[status]++;
      }
    }).immediate();
    result.batches++;
    onProgress?.({ done: Math.min(i + batchSize, ids.length), total: ids.length });
  }
  return result;
}
