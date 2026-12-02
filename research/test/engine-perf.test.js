// Performance budget of the plan: a wallet of 1,000,000 activity rows must run
// through the engine in under 60 s and under 1 GB. The history is generated
// here, deterministically (fixed seed), with every row kind the ledger handles.
// The measured time and peak memory are printed in the test output.
import { expect, test } from "bun:test";
import { runEngine } from "../engine/engine.js";

const ROWS = 1_000_000;
const MARKETS = 20_000;
const W = "0x00000000000000000000000000000000000000a1";

function mulberry(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function synthetic() {
  const rnd = mulberry(20261201);
  const markets = [], outcome_tokens = [], settlements = [];
  for (let i = 0; i < MARKETS; i++) {
    const cid = `0x${i.toString(16).padStart(8, "0")}`;
    const closed = i % 3 !== 0;
    markets.push({ condition_id: cid, metadata_status: "ok", closed: closed ? 1 : 0, final: closed ? 1 : 0, neg_risk: 0,
      outcome_prices_json: closed ? '["1","0"]' : '["0.42","0.58"]', fetched_at: 1796125800 });
    outcome_tokens.push({ token_id: `${i}a`, condition_id: cid, outcome_index: 0 }, { token_id: `${i}b`, condition_id: cid, outcome_index: 1 });
    if (closed) settlements.push({ condition_id: cid, status: "agree", kind: i % 7 === 0 ? "split" : "binary",
      payouts_json: i % 7 === 0 ? '["0.5","0.5"]' : '["1","0"]', tokens_payouts_json: null, closed_at: 1795000000 });
  }
  const activity = new Array(ROWS);
  let ts = 1700000000;
  for (let s = 0; s < ROWS; s++) {
    if (rnd() < 0.5) ts += 1 + Math.floor(rnd() * 60);
    const i = Math.floor(rnd() * MARKETS);
    const cid = markets[i].condition_id;
    const tok = rnd() < 0.5 ? `${i}a` : `${i}b`;
    const q = 1_000_000 + Math.floor(rnd() * 50_000_000);
    const r = rnd();
    let row;
    if (r < 0.62) row = { type: "TRADE", side: "BUY", condition_id: cid, token_id: tok, outcome_index: 0, size_micro: q, usdc_size_micro: Math.floor(q * 0.43), price: 0.43 };
    else if (r < 0.86) row = { type: "TRADE", side: "SELL", condition_id: cid, token_id: tok, outcome_index: 0, size_micro: Math.floor(q / 3), usdc_size_micro: Math.floor(q * 0.15), price: 0.45 };
    else if (r < 0.89) row = { type: "SPLIT", side: null, condition_id: cid, token_id: null, outcome_index: 999, size_micro: q, usdc_size_micro: q, price: 0.5 };
    else if (r < 0.91) row = { type: "MERGE", side: null, condition_id: cid, token_id: null, outcome_index: 999, size_micro: Math.floor(q / 4), usdc_size_micro: Math.floor(q / 4), price: 0 };
    else if (r < 0.95) row = { type: "REDEEM", side: null, condition_id: cid, token_id: tok, outcome_index: 0, size_micro: Math.floor(q / 5), usdc_size_micro: Math.floor(q / 5), price: 0 };
    else if (r < 0.96) row = { type: "REDEEM", side: null, condition_id: cid, token_id: null, outcome_index: 999, size_micro: q, usdc_size_micro: q, price: 0 };
    else if (r < 0.985) row = { type: "YIELD", side: null, condition_id: null, token_id: null, outcome_index: 999, size_micro: 1000, usdc_size_micro: 1000, price: 0 };
    else row = { type: "DEPOSIT", side: null, condition_id: null, token_id: null, outcome_index: 999, size_micro: q, usdc_size_micro: q, price: 0 };
    row.seq = s + 1;
    row.ts = ts;
    activity[s] = row;
  }
  return { wallet: W, as_of: 1796126400, activity, markets, outcome_tokens, settlements, positions_snapshot: null, user_stats: null };
}

const MB = 1024 * 1024;

test("1,000,000 activity rows within 60 s and 1 GB", () => {
  const input = synthetic();
  const rssBefore = process.memoryUsage().rss;
  let peak = rssBefore;
  const t0 = performance.now();
  const output = runEngine(input);
  const seconds = (performance.now() - t0) / 1000;
  peak = Math.max(peak, process.memoryUsage().rss);
  // maxRSS is the whole process's high-water mark, which includes the generated
  // input and anything earlier tests in the same process allocated. Node
  // documents kilobytes; Bun 1.3 on macOS returns bytes (measured: 1,139,376,128
  // while process.memoryUsage().rss read 1,069 MB). The unit is decided from the
  // data: a high-water mark can never be below the current RSS, so a value
  // smaller than the current RSS in bytes must be kilobytes.
  const raw = process.resourceUsage().maxRSS;
  const maxRss = raw >= peak ? raw : raw * 1024;
  // The engine run's own memory: (process high-water mark after the run) minus
  // (RSS just before it). This is an upper bound on the run's increment: the
  // high-water mark is at least the run's peak. It excludes the generated input
  // and whatever earlier test files left in this process (bun test runs every
  // file in one process, and the isolation rules forbid starting a fresh one).
  const runIncrement = maxRss - rssBefore;
  console.log(`engine perf: ${ROWS.toLocaleString()} rows, ${MARKETS.toLocaleString()} markets: ${seconds.toFixed(2)} s; ` +
    `rss before ${(rssBefore / MB).toFixed(0)} MB, after ${(peak / MB).toFixed(0)} MB, process peak (maxRSS) ${(maxRss / MB).toFixed(0)} MB, ` +
    `engine run at most +${(runIncrement / MB).toFixed(0)} MB; identity holds: ${output.identity.holds}`);
  expect(output.identity.n_rows).toBe(ROWS);
  expect(output.identity.holds).toBe(true);
  expect(seconds).toBeLessThan(60);
  expect(runIncrement).toBeLessThan(1024 * MB);
}, 180_000);
