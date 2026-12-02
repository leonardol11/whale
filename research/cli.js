#!/usr/bin/env bun
// bun research/cli.js sync <wallet|@handle|profile-url> [--db path] [--overlap secs] [--allow-shrink] [--rate n]
// bun research/cli.js status <wallet|@handle|profile-url> [--db path]
// bun research/cli.js engine <wallet|@handle|profile-url> [--db path]   recompute P&L and checks from stored data (no network)
// bun research/cli.js dump [--db path] [--stable]          deterministic dump to stdout (for comparisons)
import { DEFAULT_DB_PATH, openDb } from "./db/db.js";
import { dumpTables, STABLE } from "./db/dump.js";
import { cashCheckPassed, clearEngineRun, computeAndStore, latestEngineRun, WITHHELD } from "./engine/store.js";
import { createHttp } from "./sources/http.js";
import { parseQuery, ResolveError } from "./sources/resolve.js";
import { computeCompleteness } from "./sync/completeness.js";
import { runSync } from "./sync/pipeline.js";
import { walletStatus } from "./sync/status.js";

// Everything printed can carry API text (handles, sides, condition ids, error
// messages), which is untrusted. Control characters, including ESC, and the
// Unicode direction overrides are replaced at the point of output, so no value
// reaches the terminal as an escape sequence however it got into a line.
// Ranges are given as code points so this file holds no invisible characters:
// C0 controls except newline, DEL and C1 controls, zero-width and direction marks,
// line/paragraph separators with the embedding overrides, and the isolates.
const UNSAFE_RANGES = [[0x00, 0x09], [0x0b, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2066, 0x2069]];
const unsafe = code => UNSAFE_RANGES.some(([lo, hi]) => code >= lo && code <= hi);
const printable = line => Array.from(String(line ?? ""), ch => (unsafe(ch.codePointAt(0)) ? "?" : ch)).join("");
const clean = v => printable(v).replace(/\n/g, "?");
const console = Object.freeze({
  log: line => process.stdout.write(printable(line) + "\n"),
  error: line => process.stderr.write(printable(line) + "\n"),
});
const iso = ts => (Number.isFinite(ts) ? new Date(ts * 1000).toISOString().replace(".000Z", "Z") : "n/a");

function fail(message) {
  console.error(message);
  process.exit(2);
}

function parseArgs(argv) {
  const args = { _: [] };
  const value = flag => {
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) fail(`${flag} needs a value.`);
    return v;
  };
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") args.db = value(a);
    else if (a === "--overlap") {
      args.overlap = Number(value(a));
      if (!Number.isFinite(args.overlap) || args.overlap < 0) fail("--overlap must be a number of seconds, 0 or more.");
    } else if (a === "--rate") {
      args.rate = Number(value(a));
      if (!Number.isFinite(args.rate) || args.rate <= 0) fail("--rate must be a number of requests per second above 0.");
    } else if (a === "--allow-shrink") args.allowShrink = true;
    else if (a === "--full") args.full = true;
    else if (a === "--stable") args.stable = true;
    else if (a === "--quiet") args.quiet = true;
    else args._.push(a);
  }
  return args;
}

function usage() {
  fail("usage: bun research/cli.js sync <wallet|@handle|profile-url> [--db path] [--overlap secs] [--rate n] [--full] [--allow-shrink]\n       bun research/cli.js status <wallet|@handle|profile-url> [--db path]\n       bun research/cli.js engine <wallet|@handle|profile-url> [--db path]\n       bun research/cli.js dump [--db path] [--stable]");
}

function walletSummary(db, wallet) {
  const byType = db.query(`SELECT type, side, COUNT(*) AS n FROM raw_activity WHERE query_wallet = ? GROUP BY type, side ORDER BY n DESC`).all(wallet);
  const span = db.query(`SELECT COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last, COUNT(DISTINCT proxy_wallet) AS proxies,
                           COUNT(DISTINCT condition_id) AS conditions, SUM(dup_ordinal > 0) AS dups
                         FROM raw_activity WHERE query_wallet = ?`).get(wallet);
  const markets = db.query(`
    SELECT COUNT(*) AS n, SUM(m.metadata_status = 'ok') AS ok, SUM(m.metadata_status = 'missing') AS missing, SUM(m.final) AS final,
           SUM(m.condition_id IS NULL) AS unfetched
    FROM (SELECT DISTINCT condition_id FROM raw_activity WHERE query_wallet = ? AND condition_id IS NOT NULL) a
    LEFT JOIN markets m ON m.condition_id = a.condition_id`).get(wallet);
  const missingIds = db.query(`
    SELECT DISTINCT a.condition_id AS id FROM raw_activity a JOIN markets m ON m.condition_id = a.condition_id
    WHERE a.query_wallet = ? AND m.metadata_status = 'missing' ORDER BY 1`).all(wallet).map(r => r.id);
  const tokens = db.query(`
    SELECT COUNT(DISTINCT a.token_id) AS n, COUNT(DISTINCT CASE WHEN t.token_id IS NULL THEN a.token_id END) AS unmapped
    FROM raw_activity a LEFT JOIN outcome_tokens t ON t.token_id = a.token_id WHERE a.query_wallet = ? AND a.token_id IS NOT NULL`).get(wallet);
  const states = db.query(`SELECT * FROM sync_state WHERE wallet = ? ORDER BY stream`).all(wallet);
  return { byType, span, markets, missingIds, tokens, states };
}

function printSummary(s) {
  console.log("\nRows by type:");
  const totals = new Map();
  for (const r of s.byType) totals.set(r.type, (totals.get(r.type) ?? 0) + r.n);
  for (const [type, n] of [...totals].sort((a, b) => b[1] - a[1])) {
    const sides = s.byType.filter(r => r.type === type && r.side).map(r => `${r.side} ${r.n}`).join(", ");
    console.log(`  ${type.padEnd(20)} ${String(n).padStart(8)}${sides ? `   (${sides})` : ""}`);
  }
  console.log(`  ${"total".padEnd(20)} ${String(s.span.n).padStart(8)}`);
  console.log(`First / last: ${iso(s.span.first)} / ${iso(s.span.last)}`);
  console.log(`Proxy wallets in feed: ${s.span.proxies}; rows with dup_ordinal > 0: ${s.span.dups ?? 0}`);
  console.log(`Markets: ${s.markets.n} condition ids; metadata ok ${s.markets.ok ?? 0}, missing ${s.markets.missing ?? 0}, final ${s.markets.final ?? 0}, not yet fetched ${s.markets.unfetched ?? 0}`);
  if (s.missingIds.length) console.log(`  missing metadata: ${s.missingIds.join(", ")}`);
  console.log(`Outcome tokens seen: ${s.tokens.n}; without a Gamma token mapping: ${s.tokens.unmapped}`);
  for (const st of s.states) {
    console.log(`Stream ${st.stream}: ${st.status}, ${st.rows} rows, last ts ${iso(st.last_ts)}${st.cursor ? ", resumable cursor stored" : ""}${st.error ? `, last error: ${clean(st.error)}` : ""}`);
  }
}

// Snapshots of Polymarket's own figures, settlement checks and the completeness record.
function printReconciliationInputs(db, wallet) {
  const st = walletStatus(db, wallet);
  if (!st.known) return;
  const p = st.snapshots.positions;
  const lists = p?.detail?.lists ? Object.entries(p.detail.lists).map(([name, l]) => `${name} ${l.rows}`).join(", ") : "";
  console.log(p
    ? `Positions snapshot: ${p.rows} rows (${lists})${p.detail?.duplicateKeys ? `, ${p.detail.duplicateKeys} keys seen twice` : ""}, taken ${iso(p.completedAt)}`
    : "Positions snapshot: none");
  console.log(st.snapshots.user_stats ? `User stats snapshot: taken ${iso(st.snapshots.user_stats.completedAt)}` : "User stats snapshot: none");
  console.log(`Settlements: ${st.settlements.agree} confirmed by both sources, ${st.settlements.unconfirmed} unconfirmed, ${st.settlements.conflict} in conflict`);
  const c = st.completeness;
  if (!c) {
    console.log("Completeness: not computed yet");
    return;
  }
  console.log(`\nCompleteness (run ${c.runId}): ${c.grade ? `grade ${c.grade}` : `no grade yet, at best ${c.ceiling}`}`);
  const mark = { pass: "ok  ", fail: "FAIL", noted: "note", not_evaluated: "n/a " };
  for (const k of c.checks) console.log(`  ${mark[k.status] ?? k.status} [${k.level}] ${k.id}: ${k.detail}`);
}

// Money for display only: micro-USD -> "$1,234.56"; null is "n/a", never 0.
function money(micro) {
  if (micro === null || micro === undefined) return "n/a";
  const big = BigInt(micro);
  const neg = big < 0n;
  const abs = neg ? -big : big;
  const cents = (abs + 5_000n) / 10_000n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${whole}.${(cents % 100n).toString().padStart(2, "0")}`;
}
const pct = v => (v === null || v === undefined ? "n/a" : `${(v * 100).toFixed(1)}%`);

// The stored engine output (QUANT_METHODOLOGY §5, §6). Every figure is printed
// with what it leaves out; the reconciliation shows the raw difference first.
function printEngine(db, wallet) {
  const run = latestEngineRun(db, wallet);
  if (!run) {
    console.log("\nEngine: not run yet");
    return;
  }
  if (run.withheld) {
    console.log(`\nEngine v${run.engineVersion}, sync run ${run.syncRunId ?? "n/a"}: ${run.withheld}`);
    return;
  }
  const { wallet: w, identity, reconciliation } = run.output;
  console.log(`\nEngine v${run.engineVersion}${run.current ? "" : " (stale: produced by another engine version)"}, sync run ${run.syncRunId ?? "n/a"}, ${run.rows} rows in ${run.ms} ms, prices as of ${iso(run.asOf)}`);
  console.log(`  Net P&L ${money(w.net_pnl_micro)}${w.net_pnl_complete ? "" : "  (incomplete, see below)"}`);
  console.log(`    realized ${money(w.realized_pnl_micro)} (cash ${money(w.realized_cash_pnl_micro)}, unredeemed ${money(w.unredeemed_pnl_micro)}); unrealized ${money(w.unrealized_pnl_micro)}; income ${money(w.income_micro)}`);
  const left = [];
  if (w.n_excluded) left.push(`${w.n_excluded} of ${w.n_markets} markets excluded (known cash ${money(w.excluded_cash_known_micro)})`);
  if (w.unrealized_n_null) left.push(`${w.unrealized_n_null} open market(s) with no value, cost ${money(w.unvalued_cost_micro)}`);
  if (w.income_n_null) left.push(`${w.income_n_null} income row(s) with unknown cash`);
  if (w.unrealized_n_stale) left.push(`${w.unrealized_n_stale} open market(s) on a stale price (${money(w.unrealized_stale_micro)})`);
  const unmapped = Object.entries(w.unmapped_types ?? {}).map(([type, n]) => `${n} ${clean(type)}`);
  if (unmapped.length) left.push(`rows with no ledger mapping: ${unmapped.join(", ")} (cash ${money(w.unmapped_cash_abs_micro)}, unsigned)`);
  if (w.n_unattributed) left.push(`${w.n_unattributed} row(s) that name no market (cash ${money(w.unattributed_cash_micro)})`);
  if (w.n_rows_without_wallet) left.push(`${w.n_rows_without_wallet} row(s) without a wallet`);
  if (left.length) console.log(`    not in the figures: ${left.join("; ")}`);
  const wr = w.win_rate;
  console.log(`  Win rate ${pct(wr.rate)} (${wr.wins} wins, ${wr.losses} losses, ${wr.breakeven} breakeven; 95% interval ${pct(wr.wilson_low)} to ${pct(wr.wilson_high)}); open ${wr.n_open}, payout unknown ${wr.n_payout_unknown}, excluded ${wr.n_excluded}`);
  const pf = w.profit_factor;
  console.log(`  Profit factor ${pf.value === null ? `n/a (${clean(pf.reason)})` : pf.value.toFixed(2)} (wins ${money(pf.gross_win_micro)}, losses ${money(pf.gross_loss_micro)})`);
  const r = w.roi;
  console.log(`  ROI ${pct(r.on_cost.value)} on cost ${money(r.on_cost.cost_micro)}; ${pct(r.on_peak_capital.value)} on peak capital ${money(r.on_peak_capital.peak_micro)}; ${pct(r.on_peak_risk_capital.value)} on peak risk capital ${money(r.on_peak_risk_capital.peak_micro)}`);
  console.log("  Settlement breakdown:");
  for (const [bucket, b] of Object.entries(w.settlement_breakdown)) {
    if (b.n) console.log(`    ${bucket.padEnd(15)} ${String(b.n).padStart(6)} markets  ${money(b.net_pnl_micro).padStart(16)}  (${b.wins} wins, ${b.losses} losses, ${b.breakeven} breakeven)`);
  }
  console.log(`  Fees (estimated from prices, in no P&L figure) ${money(w.fees_estimated_micro)}`);
  console.log(`  Cash identities: ${identity.holds ? "hold" : `FAIL on ${identity.n_failed} markets`} (${identity.n_markets_checked} markets; ${identity.n_rows} rows = ${identity.n_rows_applied} applied + ${identity.n_rows_unmapped} unmapped)`);
  const b = w.balance_check;
  console.log(`  Balances against Polymarket's positions: ${b.status}${b.status === "not_evaluated" ? "" : ` (${b.n_match} match, ${b.n_not_comparable} not comparable, ${b.n_worthless_residual} worthless residual, ${b.n_mismatch} mismatch)`}`);
  const t = reconciliation.totals;
  console.log("  Against Polymarket (compared only, never an input):");
  console.log(`    realized: engine ${money(t.engine_realized_micro)}, Polymarket ${money(t.polymarket_realized_micro)}, difference ${money(t.total_diff_micro)}`);
  if (t.status === "evaluated") {
    const c = t.comparable;
    console.log(`    comparable markets (${c.n}): net ${money(c.diff_micro)}, sum of absolute differences ${money(c.gross_abs_diff_micro)}; ${c.n_beyond_cent} beyond $0.01, ${c.n_beyond_dollar} beyond $1`);
    console.log(`    engine only: ${t.engine_only.n} markets ${money(t.engine_only.engine_micro)}; without metadata: ${t.engine_only_no_metadata.n} markets ${money(t.engine_only_no_metadata.engine_micro)}; not comparable: ${t.not_comparable.n}; Polymarket only: ${t.polymarket_only.n} markets ${money(t.polymarket_only.polymarket_micro)}`);
    console.log(`    reported by Polymarket outside its position rows: ${money(t.polymarket_unlisted_micro)}`);
    const k = t.comparable_market_check;
    console.log(`    comparable-market check: ${k.status}${k.status === "not_evaluated" ? "" : ` (${money(k.gross_abs_diff_micro)} against a limit of ${money(k.limit_micro)})`}`);
  } else {
    console.log("    per-market comparison: not evaluated (no positions snapshot)");
  }
}

function resolveStored(db, query) {
  let parsed;
  try {
    parsed = parseQuery(query);
  } catch (error) {
    if (!(error instanceof ResolveError)) throw error;
    console.error(`Could not resolve: ${clean(error.message)}`);
    process.exit(3);
  }
  if (parsed.wallet) return db.query("SELECT address FROM wallets WHERE address = ?").get(parsed.wallet)?.address ?? parsed.wallet;
  const wallet = db.query("SELECT address FROM wallet_aliases WHERE query = ?").get(parsed.handle.toLowerCase())?.address;
  if (!wallet) {
    console.error(`No cached wallet for handle "${clean(parsed.handle)}". Run sync first.`);
    process.exit(3);
  }
  return wallet;
}

// Recomputes the engine output from what is stored (no network) and prints it.
function cmdEngine(args) {
  const query = args._[1];
  if (!query) usage();
  const db = openDb(args.db ?? DEFAULT_DB_PATH);
  const wallet = resolveStored(db, query);
  const run = db.query("SELECT id, finished_at FROM sync_runs WHERE wallet = ? AND status = 'ok' ORDER BY id DESC LIMIT 1").get(wallet);
  if (!run) {
    console.error(`Wallet ${wallet} has no completed sync. Run sync first.`);
    process.exit(3);
  }
  // Prices are judged stale relative to the end of the sync that fetched them.
  let engine;
  try {
    engine = { output: computeAndStore(db, wallet, { runId: run.id, asOf: run.finished_at, now: Math.floor(Date.now() / 1000), clock: () => Date.now() }).output };
  } catch (error) {
    engine = { error: `${error.name}: ${error.message}` };
    clearEngineRun(db, wallet);
  }
  if (!cashCheckPassed(engine.output)) {
    const why = engine.error ? `the engine did not finish: ${clean(engine.error).slice(0, 300)}` : "cash check failed";
    console.error(`ENGINE DEFECT: ${why}. All figures are withheld.`);
    process.exitCode = 1;
  }
  const completeness = computeCompleteness(db, wallet, { runId: run.id, engine });
  if (engine.error) console.log(`\n${WITHHELD}`);
  else printEngine(db, wallet);
  console.log(`\nCompleteness (run ${run.id}): ${completeness.grade ? `grade ${completeness.grade}` : `no grade, at best ${completeness.ceiling}`}`);
  const mark = { pass: "ok  ", fail: "FAIL", noted: "note", not_evaluated: "n/a " };
  for (const k of completeness.checks) console.log(`  ${mark[k.status] ?? k.status} [${k.level}] ${k.id}: ${k.detail}`);
  db.close();
}

async function cmdSync(args) {
  const query = args._[1];
  if (!query) usage();
  const db = openDb(args.db ?? DEFAULT_DB_PATH);
  const http = createHttp(args.rate ? { ratePerSec: args.rate } : {});
  const started = Date.now();
  const log = msg => console.log(clean(msg));
  try {
    const res = await runSync({
      db, http, query, log, overlapSec: args.overlap, allowShrink: args.allowShrink, fullWalk: args.full,
      onProgress: p => {
        if (args.quiet) return;
        if (p.phase === "activity") console.log(`  ${p.stream} ${p.mode} page ${p.page}: ${p.rows} rows, up to ${iso(p.lastTs)}`);
        else if (p.phase === "markets" || p.phase === "settlements") console.log(`  ${p.phase} ${p.done}/${p.total}`);
        else if (p.phase === "positions") console.log(`  positions ${p.list} page ${p.page}: ${p.rows} rows`);
      },
    });
    console.log(`\nWallet ${res.wallet} (resolved via ${res.resolved.resolvedVia}${res.resolved.fromCache ? ", cached" : ""}; name ${clean(res.resolved.name)}, pseudonym ${clean(res.resolved.pseudonym)})`);
    for (const [stream, r] of Object.entries(res.activity)) {
      const change = r.mode === "incremental" ? `; ${r.fullWalk ? "full re-walk" : `window from ${iso(r.windowStart)}`}: ${r.added} added, ${r.removed} removed${r.reordered ? ", reordered" : ""}` : "";
      console.log(`  ${stream}: ${r.mode}, ${r.pages} pages, ${r.fetched} rows fetched${change}${r.cursorFallbacks ? `, ${r.cursorFallbacks} cursor fallbacks` : ""}`);
      const q = r.quality;
      if (q.inexactMicro || q.nullSize || q.nullUsdcSize) console.log(`    quality: ${q.inexactMicro} values rounded to micro units, ${q.nullSize} null size, ${q.nullUsdcSize} null usdc_size`);
    }
    console.log(`  markets: ${res.markets.requested} requested, ${res.markets.returned} returned, ${res.markets.missing} missing, ${res.markets.final} final${res.markets.demoted ? `, ${res.markets.demoted} stored payouts withdrawn (not a settlement vector)` : ""}`);
    const s = res.settlements;
    console.log(`  settlements: ${s.checked} checked against /v2/tokens: ${s.agree} agree, ${s.unconfirmed} unconfirmed, ${s.conflict} in conflict${s.removed ? `, ${s.removed} withdrawn` : ""}`);
    printSummary(walletSummary(db, res.wallet));
    if (res.engine?.withheld) process.exitCode = 1;
    if (res.engine?.error) console.log(`\n${WITHHELD}`);
    else printEngine(db, res.wallet);
    printReconciliationInputs(db, res.wallet);
    const c = res.counters;
    console.log(`Requests ${c.requests}, retries ${c.retries}, rate-limited ${c.rateLimited}, server errors ${c.serverErrors}, network errors ${c.networkErrors}; run ${res.runId}; ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (error) {
    if (error instanceof ResolveError) {
      console.error(`Could not resolve: ${clean(error.message)}`);
      for (const c of error.candidates) console.error(`  ${c.address}  name=${clean(c.name)}  pseudonym=${clean(c.pseudonym)}`);
      process.exit(3);
    }
    console.error(`\nSync failed: ${clean(error.name)}: ${clean(error.message)}`);
    if (error.wallet) {
      console.error("Everything committed before the failure is kept; rerun the same command to resume.");
      printSummary(walletSummary(db, error.wallet));
      printReconciliationInputs(db, error.wallet);
    }
    if (error.counters) console.error(`Requests ${error.counters.requests}, retries ${error.counters.retries}, rate-limited ${error.counters.rateLimited}`);
    process.exit(1);
  } finally {
    db.close();
  }
}

function cmdStatus(args) {
  const query = args._[1];
  if (!query) usage();
  const db = openDb(args.db ?? DEFAULT_DB_PATH);
  const wallet = resolveStored(db, query);
  const w = db.query("SELECT * FROM wallets WHERE address = ?").get(wallet);
  if (!w) {
    console.log(`Wallet ${wallet} has never been synced.`);
    return;
  }
  console.log(`Wallet ${wallet} (name ${clean(w.name)}, pseudonym ${clean(w.pseudonym)}, resolved via ${w.resolved_via})`);
  printSummary(walletSummary(db, wallet));
  printEngine(db, wallet);
  printReconciliationInputs(db, wallet);
  console.log("\nRecent runs:");
  for (const r of db.query(`SELECT * FROM sync_runs WHERE wallet = ? ORDER BY id DESC LIMIT 5`).all(wallet)) {
    console.log(`  #${r.id} ${iso(r.started_at)} ${r.status} rows ${r.rows} requests ${r.requests} retries ${r.retries} rate-limited ${r.rate_limited}${r.error ? ` error: ${clean(r.error).slice(0, 200)}` : ""}`);
  }
  db.close();
}

function cmdDump(args) {
  const db = openDb(args.db ?? DEFAULT_DB_PATH);
  process.stdout.write(dumpTables(db, args.stable ? { tables: STABLE } : undefined));
  db.close();
}

const args = parseArgs(process.argv.slice(2));
if (args._[0] === "sync") await cmdSync(args);
else if (args._[0] === "status") cmdStatus(args);
else if (args._[0] === "engine") cmdEngine(args);
else if (args._[0] === "dump") cmdDump(args);
else usage();
