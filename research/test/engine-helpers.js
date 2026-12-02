// Helpers for the engine tests: fixture loading and the fixture matcher of
// research/engine/fixtures/README.md, plus inserting a fixture's input into a
// research database for the loader test.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const FIXTURE_DIR = resolve(import.meta.dir, "..", "engine", "fixtures");

export function loadFixtures() {
  return readdirSync(FIXTURE_DIR).filter(f => f.endsWith(".json")).sort()
    .map(file => ({ file, ...JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) }));
}

const FLOAT_TOL = 1e-9;
const show = v => (typeof v === "bigint" ? `${v}n` : JSON.stringify(v));

// The README rules: subset match on objects; integers exact; null must be null
// (not 0, not absent); `flags` arrays compared as sets; non-integer numbers
// within 1e-9 absolute; other arrays element by element with equal length.
// -> list of mismatch descriptions "path: expected X, actual Y" (empty = match)
export function matchExpected(expected, actual, path = "", out = []) {
  const key = path.split(".").pop();
  if (expected === null) {
    if (actual !== null) out.push(`${path}: expected null, actual ${actual === undefined ? "absent" : show(actual)}`);
    return out;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      out.push(`${path}: expected ${show(expected)}, actual ${actual === undefined ? "absent" : show(actual)}`);
      return out;
    }
    if (key === "flags") {
      const a = [...new Set(actual)].sort();
      const e = [...new Set(expected)].sort();
      if (a.length !== e.length || a.some((x, i) => x !== e[i])) out.push(`${path}: expected set ${show(e)}, actual set ${show(a)}`);
      return out;
    }
    if (expected.length !== actual.length) {
      out.push(`${path}: expected ${expected.length} elements ${show(expected)}, actual ${actual.length} ${JSON.stringify(actual, (k, v) => (typeof v === "bigint" ? `${v}n` : v))}`);
      return out;
    }
    expected.forEach((e, i) => matchExpected(e, actual[i], `${path}[${i}]`, out));
    return out;
  }
  if (typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) {
      out.push(`${path}: expected an object, actual ${actual === undefined ? "absent" : show(actual)}`);
      return out;
    }
    for (const [k, e] of Object.entries(expected)) matchExpected(e, actual[k], path ? `${path}.${k}` : k, out);
    return out;
  }
  if (typeof expected === "number") {
    if (Number.isInteger(expected)) {
      const ok = (typeof actual === "number" && actual === expected) || (typeof actual === "bigint" && actual === BigInt(expected));
      if (!ok) out.push(`${path}: expected ${expected}, actual ${actual === undefined ? "absent" : show(actual)}`);
    } else if (typeof actual !== "number" || !(Math.abs(actual - expected) <= FLOAT_TOL)) {
      out.push(`${path}: expected ${expected} (±1e-9), actual ${actual === undefined ? "absent" : show(actual)}`);
    }
    return out;
  }
  if (actual !== expected) out.push(`${path}: expected ${show(expected)}, actual ${actual === undefined ? "absent" : show(actual)}`);
  return out;
}

// Insert a fixture input into a migrated research DB (tempDb from helpers.js).
// Only tables the loader reads. Returns nothing.
export function insertFixture(db, input, { runId = 1, now = 1_800_000_000 } = {}) {
  const w = input.wallet;
  const wallets = new Set([w]);
  for (const r of input.activity) wallets.add("query_wallet" in r ? r.query_wallet : w);
  for (const a of wallets) {
    if (a === null) continue;
    db.query("INSERT OR IGNORE INTO wallets (address, resolved_via, created_at, fetched_at) VALUES (?, 'address', ?, ?)").run(a, now, now);
  }
  db.query("INSERT INTO sync_runs (id, wallet, kind, started_at, finished_at, status) VALUES (?, ?, 'sync', ?, ?, 'ok')").run(runId, w, now, now);
  for (const m of input.markets) {
    db.query(`INSERT INTO markets (condition_id, metadata_status, closed, final, neg_risk, neg_risk_market_id, outcome_prices_json, first_requested_at, fetched_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.condition_id, m.metadata_status, m.closed, m.final, m.neg_risk, m.neg_risk_market_id ?? null, m.outcome_prices_json, now, m.fetched_at);
  }
  for (const t of input.outcome_tokens) {
    db.query("INSERT INTO outcome_tokens (token_id, condition_id, outcome_index, fetched_at) VALUES (?, ?, ?, ?)").run(t.token_id, t.condition_id, t.outcome_index, now);
  }
  for (const s of input.settlements) {
    db.query(`INSERT INTO settlements (condition_id, status, kind, payouts_json, tokens_payouts_json, closed_at, tokens_checked_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(s.condition_id, s.status, s.kind, s.payouts_json, s.tokens_payouts_json, s.closed_at, now, now);
  }
  input.activity.forEach((r, i) => {
    db.query(`INSERT INTO raw_activity (query_wallet, stream, seq, proxy_wallet, ts, type, condition_id, token_id, side, outcome_index,
                size_micro, usdc_size_micro, price, row_hash, dup_ordinal, payload_json, sync_run_id, fetched_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("query_wallet" in r ? r.query_wallet : w, r.stream ?? "activity", r.seq, "proxy_wallet" in r ? r.proxy_wallet : w, r.ts, r.type,
        r.condition_id, r.token_id, r.side, r.outcome_index, r.size_micro, r.usdc_size_micro, r.price,
        `hash-${i}`, r.dup_ordinal ?? 0, JSON.stringify(r), runId, now);
  });
  if (input.positions_snapshot) {
    const id = Number(db.query("INSERT INTO snapshots (wallet, kind, sync_run_id, started_at, completed_at, rows) VALUES (?, 'positions', ?, ?, ?, ?)")
      .run(w, runId, now, now, input.positions_snapshot.rows.length).lastInsertRowid);
    input.positions_snapshot.rows.forEach((r, seq) => {
      db.query(`INSERT INTO raw_positions (snapshot_id, list, seq, proxy_wallet, token_id, condition_id, current_size_micro, realized_pnl_micro, payload_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, r.list, seq, w, r.token_id, r.condition_id, r.current_size_micro, r.realized_pnl_micro, JSON.stringify(r));
    });
  }
  if (input.user_stats) {
    const id = Number(db.query("INSERT INTO snapshots (wallet, kind, sync_run_id, started_at, completed_at, rows) VALUES (?, 'user_stats', ?, ?, ?, 1)")
      .run(w, runId, now, now).lastInsertRowid);
    db.query("INSERT INTO raw_user_stats (snapshot_id, payload_json) VALUES (?, ?)").run(id, JSON.stringify(input.user_stats));
  }
}
