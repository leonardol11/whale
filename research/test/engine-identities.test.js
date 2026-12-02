// Identities (I1)-(I4) of QUANT_METHODOLOGY §6.1 and the fault injection the
// Quant Auditor asked for: with a correct engine they hold on every fixture;
// when the ledger drops a row after the raw cash total is taken, applies a row
// twice, or files a row under two markets, (I3) or (I4) must fail.
//
// Faults are injected by calling the engine's own internal steps with a
// tampered row list (drop, double) or through the ledger's uncounted apply hook
// (second market). No production flag exists for any of this.
import { describe, expect, test } from "bun:test";
import { assemble, buildReference, rawCashTotal, runEngine, runLedger, selectRows } from "../engine/engine.js";
import { classify } from "../engine/rows.js";
import { loadFixtures } from "./engine-helpers.js";

const fixtures = loadFixtures();

// The test's own sign table, written from the §2.2 table, independent of the engine.
function independentCashTotal(rows) {
  const sign = r => {
    if (r.type === "TRADE") return r.side === "BUY" ? -1n : r.side === "SELL" ? 1n : null;
    if (r.type === "TIP") return r.side === "IN" ? 1n : r.side === "OUT" ? -1n : null;
    if (["SPLIT", "WITHDRAWAL"].includes(r.type)) return -1n;
    if (["MERGE", "REDEEM", "DEPOSIT", "MAKER_REBATE", "TAKER_REBATE", "REWARD", "YIELD", "REFERRAL_REWARD"].includes(r.type)) return 1n;
    return null;
  };
  let t = 0n;
  for (const r of rows) {
    const s = sign(r);
    if (s !== null && r.usdc_size_micro !== null) t += s * BigInt(r.usdc_size_micro);
  }
  return t;
}

const big = v => (v === null ? 0n : BigInt(v));

function runWith(input, tamper) {
  const ref = buildReference(input);
  const sel = selectRows(input);
  const raw = rawCashTotal(sel.rows); // taken before any tampering
  const ledger = tamper(ref, sel.rows);
  return assemble({ input, ref, sel, raw, ledger });
}

const failed = (outp, id) => outp.identity.failures.some(f => f.identity === id);

describe("identities hold on every fixture", () => {
  for (const fx of fixtures) {
    test(fx.file, () => {
      const outp = runEngine(structuredClone(fx.input));
      expect(outp.identity.failures).toEqual([]);
      expect(outp.identity.holds).toBe(true);
      // Left side of (I3) from the raw rows: equal to the test's own pass over them.
      const sel = selectRows(structuredClone(fx.input));
      expect(BigInt(outp.identity.cash_total_micro)).toBe(independentCashTotal(sel.rows));
      // Right side of (I3) rebuilt from engine outputs only.
      let right = big(outp.wallet.unattributed_cash_micro) + big(outp.wallet.income_micro) + big(outp.wallet.funding.net_micro);
      for (const m of Object.values(outp.markets)) right += BigInt(m.cash_known_micro);
      expect(right).toBe(BigInt(outp.identity.cash_total_micro));
      expect(outp.identity.n_rows).toBe(sel.rows.length);
      expect(outp.identity.n_rows_applied + outp.identity.n_rows_unmapped).toBe(sel.rows.length);
    });
  }
});

describe("fault injection breaks (I3) or (I4)", () => {
  let injected = { drop: 0, double: 0, twoMarkets: 0 };

  for (const fx of fixtures) {
    test(fx.file, () => {
      const rows = selectRows(structuredClone(fx.input)).rows;
      rows.forEach((row, i) => {
        // Drop row i after the raw total was taken.
        const dropped = runWith(structuredClone(fx.input), (ref, rs) => runLedger(ref, rs.filter((_, k) => k !== i)));
        expect(dropped.identity.holds).toBe(false);
        expect(failed(dropped, "I3") || failed(dropped, "I4")).toBe(true);
        injected.drop++;

        // Apply row i twice.
        const doubled = runWith(structuredClone(fx.input), (ref, rs) => runLedger(ref, rs.flatMap((r, k) => (k === i ? [r, r] : [r]))));
        expect(doubled.identity.holds).toBe(false);
        expect(failed(doubled, "I3") || failed(doubled, "I4")).toBe(true);
        injected.double++;

        // File row i under a second market as well (counted once). Only rows that
        // file cash under a market can be filed twice; a row with no cash moves
        // no sum, which (I3) by construction cannot see.
        const kind = classify(row).kind;
        const marketRow = ["BUY", "SELL", "SPLIT", "MERGE", "REDEEM"].includes(kind) && row.condition_id !== null;
        if (marketRow && row.usdc_size_micro !== null && row.usdc_size_micro !== 0) {
          const twice = runWith(structuredClone(fx.input), (ref, rs) => {
            const l = runLedger(ref, rs);
            l.applyUncounted({ ...rs[i], condition_id: "0xinjected-second-market" });
            return l;
          });
          expect(twice.identity.holds).toBe(false);
          expect(failed(twice, "I3")).toBe(true);
          injected.twoMarkets++;
        }
      });
    });
  }

  test("faults were actually injected", () => {
    expect(injected.drop).toBeGreaterThan(200);
    expect(injected.double).toBe(injected.drop);
    expect(injected.twoMarkets).toBeGreaterThan(150);
    console.log(`fault injection: ${injected.drop} drops, ${injected.double} doubles, ${injected.twoMarkets} second-market filings; each broke (I3) or (I4)`);
  });
});
