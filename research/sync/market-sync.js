// Market metadata for every condition_id seen in raw_activity.
// Gamma /markets in batches of <= 40 ids, once with closed=true and once with
// closed=false. Closed + resolved markets with valid payouts are final and never
// refetched. Ids Gamma does not return are stored as metadata_status='missing'.
import { MAX_IDS_PER_MARKETS_CALL } from "../sources/gamma.js";
import { toMicro } from "./wallet-sync.js";

export const DEFAULT_MARKET_TTL_SEC = 6 * 3600;

const str = v => (typeof v === "string" && v !== "" ? v : null);
const bool = v => (typeof v === "boolean" ? (v ? 1 : 0) : null);
const json = v => (v == null ? null : JSON.stringify(v));

// Gamma mixes ISO ("2026-07-06T10:00:00Z") and Postgres ("2026-06-30 17:04:13+00") forms.
export function parseGammaTime(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let s = value.trim().replace(" ", "T");
  if (/[+-]\d\d$/.test(s)) s += ":00";
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

// Gamma encodes arrays as JSON strings; accept either.
export function parseList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const v = JSON.parse(value);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const ONE = 1_000_000;
const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;

// Payouts only for a closed, resolved market whose outcomePrices are a settlement
// vector: exactly one outcome pays 1 and the rest 0, or every outcome pays the
// same share of 1 (0.5/0.5 for a binary market). Entries must be plain decimal
// scalars. Anything else, such as 0.9995/0.0005, is more likely a last traded
// price than a payout and stays NULL (unknown), not final, so it is refetched.
export function resolvedPayouts(m) {
  if (m.closed !== true || m.umaResolutionStatus !== "resolved") return null;
  const prices = parseList(m.outcomePrices);
  const outcomes = parseList(m.outcomes);
  if (!prices || !outcomes || prices.length !== outcomes.length || prices.length < 2) return null;
  const micros = [];
  const raw = [];
  for (const p of prices) {
    const scalar = typeof p === "number" ? p : typeof p === "string" && PLAIN_DECIMAL.test(p.trim()) ? p.trim() : null;
    if (scalar === null) return null;
    const x = toMicro(scalar);
    if (x.micro == null || !x.exact || x.micro < 0 || x.micro > ONE) return null;
    micros.push(x.micro);
    raw.push(String(scalar));
  }
  if (micros.reduce((a, b) => a + b, 0) !== ONE) return null;
  const oneWinner = micros.filter(x => x === ONE).length === 1 && micros.every(x => x === ONE || x === 0);
  const evenSplit = micros.every(x => x === micros[0]);
  if (!oneWinner && !evenSplit) return null;
  return { raw, micro: micros };
}

// A market stored as final under an earlier, looser rule is never refetched, so
// its payout would stay wrong forever. Re-check stored finals against the current
// rule; one that no longer qualifies goes back to unknown and is refetched.
export function demoteInvalidFinals(db) {
  const invalid = [];
  for (const row of db.query("SELECT condition_id, raw_json FROM markets WHERE final = 1").iterate()) {
    let m = null;
    try {
      m = JSON.parse(row.raw_json);
    } catch {}
    if (!m || typeof m !== "object" || !resolvedPayouts(m)) invalid.push(row.condition_id);
  }
  if (!invalid.length) return 0;
  db.transaction(() => {
    const market = db.query("UPDATE markets SET final = 0, payouts_json = NULL, fetched_at = 0 WHERE condition_id = ?");
    const tokens = db.query("UPDATE outcome_tokens SET payout_raw = NULL, payout_micro = NULL WHERE condition_id = ?");
    for (const cid of invalid) {
      market.run(cid);
      tokens.run(cid);
    }
  }).immediate();
  return invalid.length;
}

export function conditionsNeedingMetadata(db, { now, ttlSec = DEFAULT_MARKET_TTL_SEC, wallet = null } = {}) {
  return db.query(`
    SELECT DISTINCT a.condition_id AS id FROM raw_activity a
    LEFT JOIN markets m ON m.condition_id = a.condition_id
    WHERE a.condition_id IS NOT NULL AND ($wallet IS NULL OR a.query_wallet = $wallet)
      AND (m.condition_id IS NULL OR (m.final = 0 AND m.fetched_at < $stale))
    ORDER BY a.condition_id`).all({ wallet, stale: now - ttlSec }).map(r => r.id);
}

function upsertMarket(db, m, { now }) {
  const payouts = resolvedPayouts(m);
  const event = Array.isArray(m.events) && m.events.length ? m.events[0] : null;
  const cid = m.conditionId.toLowerCase();
  db.query(`
    INSERT INTO markets (condition_id, metadata_status, gamma_id, question_id, question, slug, event_id, event_slug, neg_risk,
      neg_risk_market_id, market_type, version, game_start_at, end_at, closed, closed_at, resolution_status, automatically_resolved,
      resolved_by, outcomes_json, outcome_prices_json, payouts_json, rules_text, resolution_source, fallback_resolution_type,
      fees_enabled, fee_type, fee_schedule_json, tags_json, final, raw_json, first_requested_at, fetched_at)
    VALUES ($cid, 'ok', $gamma_id, $question_id, $question, $slug, $event_id, $event_slug, $neg_risk,
      $neg_risk_market_id, $market_type, $version, $game_start_at, $end_at, $closed, $closed_at, $resolution_status, $automatically_resolved,
      $resolved_by, $outcomes_json, $outcome_prices_json, $payouts_json, $rules_text, $resolution_source, $fallback_resolution_type,
      $fees_enabled, $fee_type, $fee_schedule_json, $tags_json, $final, $raw_json, $now, $now)
    ON CONFLICT(condition_id) DO UPDATE SET
      metadata_status = 'ok', gamma_id = excluded.gamma_id, question_id = excluded.question_id, question = excluded.question,
      slug = excluded.slug, event_id = excluded.event_id, event_slug = excluded.event_slug, neg_risk = excluded.neg_risk,
      neg_risk_market_id = excluded.neg_risk_market_id, market_type = excluded.market_type, version = excluded.version,
      game_start_at = excluded.game_start_at, end_at = excluded.end_at, closed = excluded.closed, closed_at = excluded.closed_at,
      resolution_status = excluded.resolution_status, automatically_resolved = excluded.automatically_resolved,
      resolved_by = excluded.resolved_by, outcomes_json = excluded.outcomes_json, outcome_prices_json = excluded.outcome_prices_json,
      payouts_json = excluded.payouts_json, rules_text = excluded.rules_text, resolution_source = excluded.resolution_source,
      fallback_resolution_type = excluded.fallback_resolution_type, fees_enabled = excluded.fees_enabled, fee_type = excluded.fee_type,
      fee_schedule_json = excluded.fee_schedule_json, tags_json = excluded.tags_json, final = excluded.final,
      raw_json = excluded.raw_json, fetched_at = excluded.fetched_at
  `).run({
    cid,
    gamma_id: m.id == null ? null : String(m.id),
    question_id: str(m.questionID),
    question: str(m.question),
    slug: str(m.slug),
    event_id: event?.id == null ? null : String(event.id),
    event_slug: str(event?.slug),
    neg_risk: bool(m.negRisk),
    neg_risk_market_id: str(m.negRiskMarketID),
    market_type: str(m.sportsMarketType),
    version: str(m.version),
    game_start_at: parseGammaTime(m.gameStartTime),
    end_at: parseGammaTime(m.endDate),
    closed: bool(m.closed),
    closed_at: parseGammaTime(m.closedTime),
    resolution_status: str(m.umaResolutionStatus),
    automatically_resolved: bool(m.automaticallyResolved),
    resolved_by: str(m.resolvedBy),
    outcomes_json: json(parseList(m.outcomes)),
    outcome_prices_json: json(parseList(m.outcomePrices)),
    payouts_json: payouts ? JSON.stringify(payouts.raw) : null,
    rules_text: str(m.description),
    resolution_source: str(m.resolutionSource),
    fallback_resolution_type: str(m.fallbackResolutionType),
    fees_enabled: bool(m.feesEnabled),
    fee_type: str(m.feeType),
    fee_schedule_json: json(m.feeSchedule ?? null),
    tags_json: json(Array.isArray(m.tags) ? m.tags : null),
    final: payouts ? 1 : 0,
    raw_json: JSON.stringify(m),
    now,
  });

  const tokens = parseList(m.clobTokenIds) ?? [];
  const labels = parseList(m.outcomes) ?? [];
  const upsertToken = db.query(`
    INSERT INTO outcome_tokens (token_id, condition_id, outcome_index, outcome_label, payout_raw, payout_micro, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(token_id) DO UPDATE SET condition_id = excluded.condition_id, outcome_index = excluded.outcome_index,
      outcome_label = excluded.outcome_label, payout_raw = excluded.payout_raw, payout_micro = excluded.payout_micro, fetched_at = excluded.fetched_at`);
  tokens.forEach((tokenId, i) => {
    if (tokenId == null || String(tokenId) === "") return;
    upsertToken.run(String(tokenId), cid, i, typeof labels[i] === "string" ? labels[i] : null,
      payouts ? payouts.raw[i] : null, payouts ? payouts.micro[i] : null, now);
  });
  return { final: Boolean(payouts) };
}

function markMissing(db, cid, { now }) {
  // Keep earlier good metadata if Gamma stops returning a market; only record
  // a missing row when we never had any.
  db.query(`
    INSERT INTO markets (condition_id, metadata_status, final, first_requested_at, fetched_at) VALUES (?, 'missing', 0, ?, ?)
    ON CONFLICT(condition_id) DO UPDATE SET fetched_at = excluded.fetched_at WHERE markets.metadata_status = 'missing'`)
    .run(cid, now, now);
}

export async function syncMarkets({
  db, gamma, counters, signal, onProgress, wallet = null,
  now = () => Math.floor(Date.now() / 1000), ttlSec = DEFAULT_MARKET_TTL_SEC, batchSize = MAX_IDS_PER_MARKETS_CALL,
}) {
  const demoted = demoteInvalidFinals(db);
  const ids = conditionsNeedingMetadata(db, { now: now(), ttlSec, wallet });
  const result = { requested: ids.length, returned: 0, missing: 0, final: 0, batches: 0, missingIds: [], keptStale: 0, demoted };
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const found = new Map();
    for (const closed of [true, false]) {
      for (const m of await gamma.marketsByConditionIds(batch, { closed, counters, signal })) {
        const cid = typeof m?.conditionId === "string" ? m.conditionId.toLowerCase() : null;
        if (cid && batch.includes(cid) && !found.has(cid)) found.set(cid, m);
      }
    }
    db.transaction(() => {
      const t = now();
      for (const cid of batch) {
        const m = found.get(cid);
        if (m) {
          result.returned++;
          if (upsertMarket(db, m, { now: t }).final) result.final++;
        } else {
          const had = db.query("SELECT metadata_status FROM markets WHERE condition_id = ?").get(cid);
          if (had?.metadata_status === "ok") result.keptStale++;
          else {
            result.missing++;
            result.missingIds.push(cid);
          }
          markMissing(db, cid, { now: t });
        }
      }
    }).immediate();
    result.batches++;
    onProgress?.({ done: Math.min(i + batchSize, ids.length), total: ids.length });
  }
  return result;
}
