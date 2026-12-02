// QA/Security (Phase 2a review): handle resolution and market payout parsing.
// A failing test here is a finding; see the QA report for severity and fix.
import { afterEach, describe, expect, test } from "bun:test";
import { createGamma } from "../sources/gamma.js";
import { parseQuery, resolveWallet, ResolveError } from "../sources/resolve.js";
import { resolvedPayouts } from "../sync/market-sync.js";
import { fakePolymarket, tempDb, testHttp } from "./helpers.js";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});
function setup(profiles) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  const fake = fakePolymarket({ profiles });
  return { ...t, fake, gamma: createGamma(testHttp(fake)) };
}
const addr = i => "0x" + i.toString(16).padStart(40, "0");

describe("qa: address-prefix resolution", () => {
  // Gamma public-search is fuzzy and returns at most limit_per_type=10 profiles.
  // When the list is full, a "unique" prefix match among the returned rows says
  // nothing about the profiles that were cut off, yet it resolves (and caches the
  // alias for 7 days).
  test("qa: a prefix match from a full (possibly truncated) search page is not trusted", async () => {
    const target = { name: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf0", proxyWallet: addr(1) };
    const noise = Array.from({ length: 9 }, (_, i) => ({ name: `0xabcdef01234-fan-${i}`, proxyWallet: addr(100 + i) }));
    const env = setup([target, ...noise]);
    env.fake.fault = u => (u.pathname === "/public-search" ? Response.json({ profiles: [target, ...noise] }) : null);
    const out = await resolveWallet("@0xabcdef01234", { db: env.db, gamma: env.gamma, now: 1 }).catch(e => e);
    expect(out).toBeInstanceOf(ResolveError);
  });

  // 8 characters is "0x" + 6 hex digits (24 bits). Polymarket's own truncated URLs
  // show 11 hex digits; a 6-digit prefix is not an identifier.
  test("qa: a 6-hex-digit prefix does not resolve to a wallet", async () => {
    const env = setup([{ name: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf0", proxyWallet: addr(1) }]);
    const out = await resolveWallet("@0xabcdef", { db: env.db, gamma: env.gamma, now: 1 }).catch(e => e);
    expect(out).toBeInstanceOf(ResolveError);
  });

  test("qa: a malformed percent-escape in a profile URL is a ResolveError, not a crash", () => {
    let err;
    try {
      parseQuery("https://polymarket.com/@%E0%A4%A");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ResolveError);
  });

  test("qa: a non-polymarket host is not accepted as a profile URL", () => {
    expect(() => parseQuery("https://evil.example/@victim#.polymarket.com")).toThrow(ResolveError);
  });
});

describe("qa: payouts", () => {
  const base = { closed: true, umaResolutionStatus: "resolved", outcomes: '["Yes","No"]' };
  // A binary Polymarket market settles to [1,0], [0,1] or [0.5,0.5]. Anything else
  // in outcomePrices of a "resolved" market is more likely a last-trade price than
  // a payout, but it is stored as a final payout and never refetched.
  test("qa: a binary market with non-settlement prices is not marked final", () => {
    expect(resolvedPayouts({ ...base, outcomePrices: '["0.9995","0.0005"]' })).toBeNull();
    expect(resolvedPayouts({ ...base, outcomePrices: '["0.7","0.3"]' })).toBeNull();
  });

  test("qa: non-scalar entries in outcomePrices are rejected", () => {
    expect(resolvedPayouts({ ...base, outcomePrices: '[[1],"0"]' })).toBeNull();
    expect(resolvedPayouts({ ...base, outcomePrices: '["1e0","0"]' })).toBeNull();
  });
});
