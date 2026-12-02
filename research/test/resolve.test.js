import { afterEach, describe, expect, test } from "bun:test";
import { createGamma } from "../sources/gamma.js";
import { parseQuery, resolveWallet, ResolveError } from "../sources/resolve.js";
import { fakePolymarket, tempDb, testHttp } from "./helpers.js";

const A = "0x" + "11".repeat(20);
const B = "0x" + "22".repeat(20);
const C = "0x" + "33".repeat(20);
const EOA = "0x" + "44".repeat(20);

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

describe("parseQuery", () => {
  test("addresses, URLs and handles", () => {
    expect(parseQuery(A.toUpperCase().replace("0X", "0x"))).toEqual({ wallet: A });
    expect(parseQuery(`https://polymarket.com/profile/${A}`)).toEqual({ wallet: A });
    expect(parseQuery("polymarket.com/@Theo4")).toEqual({ handle: "Theo4" });
    expect(parseQuery("https://polymarket.com/@0x1234abcd5678?tab=activity")).toEqual({ handle: "0x1234abcd5678" });
    expect(parseQuery("@0x1234abcd5678")).toEqual({ handle: "0x1234abcd5678" });
    expect(parseQuery("@Theo4")).toEqual({ handle: "Theo4" });
    expect(parseQuery("Theo4")).toEqual({ handle: "Theo4" });
    expect(() => parseQuery("0x123")).toThrow(ResolveError);
    expect(() => parseQuery("  ")).toThrow(ResolveError);
    expect(() => parseQuery("https://polymarket.com/event/x")).toThrow(ResolveError);
  });
});

describe("resolveWallet", () => {
  test("exact name match (case-insensitive), confirmed by public-profile, then served from the alias cache", async () => {
    const env = setup([
      { name: "Theo4", pseudonym: "P1", proxyWallet: A },
      { name: "Theo44", pseudonym: "P2", proxyWallet: B },
    ]);
    const r = await resolveWallet("@theo4", { db: env.db, gamma: env.gamma, now: 1000 });
    expect(r).toMatchObject({ address: A, resolvedVia: "search_exact", fromCache: false });
    expect(env.fake.requests.some(x => x.startsWith("/public-profile"))).toBe(true);
    const before = env.fake.requests.length;
    const again = await resolveWallet("https://polymarket.com/@THEO4", { db: env.db, gamma: env.gamma, now: 2000 });
    expect(again).toMatchObject({ address: A, fromCache: true });
    expect(env.fake.requests.length).toBe(before);
    expect(env.db.query("SELECT * FROM wallet_aliases").all()).toMatchObject([{ query: "theo4", address: A }]);
  });

  test("an address-like profile name matches a truncated URL handle only when unique", async () => {
    const env = setup([{ name: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf0", pseudonym: "Q", proxyWallet: C }]);
    const r = await resolveWallet("https://polymarket.com/@0xabcdef01234", { db: env.db, gamma: env.gamma, now: 1 });
    expect(r).toMatchObject({ address: C, resolvedVia: "search_address_prefix" });

    const env2 = setup([
      { name: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf0", proxyWallet: C },
      { name: "0xabcdef01234ffff", proxyWallet: B },
    ]);
    const err = await resolveWallet("@0xabcdef01234", { db: env2.db, gamma: env2.gamma, now: 1 }).catch(e => e);
    expect(err.code).toBe("ambiguous");
    expect(err.candidates.map(c => c.address).sort()).toEqual([B, C].sort());
  });

  test("ambiguous and not-found errors carry candidates", async () => {
    const env = setup([{ name: "Theo44", proxyWallet: B }, { name: "theo", proxyWallet: A }, { name: "THEO", proxyWallet: C }]);
    const amb = await resolveWallet("@theo", { db: env.db, gamma: env.gamma, now: 1 }).catch(e => e);
    expect(amb.code).toBe("ambiguous");
    expect(amb.candidates.length).toBe(2);
    const near = await resolveWallet("@theo4", { db: env.db, gamma: env.gamma, now: 1 }).catch(e => e);
    expect(near.code).toBe("ambiguous");
    expect(near.candidates.map(c => c.address)).toContain(B);
    const none = await resolveWallet("@nobody", { db: env.db, gamma: env.gamma, now: 1 }).catch(e => e);
    expect(none.code).toBe("not_found");
    expect(env.db.query("SELECT COUNT(*) AS n FROM wallet_aliases").get().n).toBe(0);
  });

  test("an owner (EOA) address resolves to its proxy wallet; an unknown address is kept but flagged", async () => {
    const env = setup([{ name: "x", proxyWallet: A, owner: EOA }]);
    expect(await resolveWallet(EOA, { db: env.db, gamma: env.gamma, now: 1 })).toMatchObject({ address: A, resolvedVia: "public_profile" });
    expect(await resolveWallet(A, { db: env.db, gamma: env.gamma, now: 1 })).toMatchObject({ address: A, resolvedVia: "address" });
    expect(await resolveWallet(B, { db: env.db, gamma: env.gamma, now: 1 })).toMatchObject({ address: B, resolvedVia: "address_unconfirmed" });
  });

  test("search result not confirmed by public-profile is an error", async () => {
    const env = setup([{ name: "Theo4", proxyWallet: A }]);
    env.fake.fault = u => (u.pathname === "/public-profile" ? new Response(JSON.stringify({ name: "someone-else", proxyWallet: A }), { status: 200 }) : null);
    const err = await resolveWallet("@Theo4", { db: env.db, gamma: env.gamma, now: 1 }).catch(e => e);
    expect(err.code).toBe("unconfirmed");
  });
});
