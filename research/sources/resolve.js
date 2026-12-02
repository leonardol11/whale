// Resolves a 0x address, a polymarket.com profile URL or a @handle to a proxy
// wallet, using Gamma public-search (exact name match, case-insensitive) and
// confirming with public-profile. Handle results are cached in wallet_aliases.
// No polymarket.com HTML is fetched.

import { PROFILE_SEARCH_LIMIT } from "./gamma.js";

export const ALIAS_TTL_SEC = 7 * 24 * 3600;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEXISH = /^0x[0-9a-fA-F]+$/;
const URL_SCHEME = /^https?:\/\//i;
const BARE_POLYMARKET = /^([a-z0-9-]+\.)*polymarket\.com(?=[/?#:]|$)/i;
// A truncated address-like handle must carry at least this many hex digits
// (40 bits) before a prefix match is accepted. Polymarket's own truncated
// profile URLs show 11; anything shorter is not an identifier.
export const MIN_PREFIX_HEX_DIGITS = 10;

export class ResolveError extends Error {
  constructor(message, { code, candidates = [] } = {}) {
    super(message);
    this.name = "ResolveError";
    this.code = code; // invalid | not_found | ambiguous | unconfirmed
    this.candidates = candidates;
  }
}

// -> { wallet } | { handle }
export function parseQuery(raw) {
  let q = String(raw ?? "").trim();
  if (!q) throw new ResolveError("Enter a wallet address, a polymarket.com profile URL or a @handle.", { code: "invalid" });
  let explicitHandle = false;
  const hasScheme = URL_SCHEME.test(q);
  if (hasScheme || BARE_POLYMARKET.test(q)) {
    let url;
    try {
      url = new URL(hasScheme ? q : `https://${q}`);
    } catch {
      throw new ResolveError("That profile URL could not be parsed.", { code: "invalid" });
    }
    // The host itself must be polymarket.com; the name appearing elsewhere in
    // the string (path, fragment, userinfo) does not make it a profile URL.
    const host = url.hostname.toLowerCase();
    if (host !== "polymarket.com" && !host.endsWith(".polymarket.com")) {
      throw new ResolveError("That URL is not a polymarket.com profile URL.", { code: "invalid" });
    }
    const path = url.pathname;
    const addr = path.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/);
    if (addr) return { wallet: addr[0].toLowerCase() };
    const handle = path.match(/\/@([^/?#]+)/) || path.match(/\/profile\/([^/?#]+)/);
    if (!handle) throw new ResolveError("That URL is not a polymarket.com profile URL.", { code: "invalid" });
    try {
      q = decodeURIComponent(handle[1]);
    } catch {
      throw new ResolveError("That profile URL could not be parsed.", { code: "invalid" });
    }
    explicitHandle = true;
  }
  if (q.startsWith("@")) {
    q = q.slice(1);
    explicitHandle = true;
  }
  if (ADDRESS.test(q)) return { wallet: q.toLowerCase() };
  // A bare short hex string is more likely a mistyped address than a handle.
  if (!explicitHandle && HEXISH.test(q)) {
    throw new ResolveError("Wallet addresses are 0x followed by 40 hex characters. For a handle, prefix it with @.", { code: "invalid" });
  }
  if (!q || q.length > 100 || /[\s/?#]/.test(q)) throw new ResolveError("That handle is not valid.", { code: "invalid" });
  return { handle: q };
}

const lower = s => (typeof s === "string" ? s.toLowerCase() : "");
const toCandidate = p => ({ address: lower(p.proxyWallet), name: p.name ?? null, pseudonym: p.pseudonym ?? null });

function parseTime(value) {
  const t = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function upsertWallet(db, { address, profile, resolvedVia, now }) {
  db.query(`
    INSERT INTO wallets (address, name, pseudonym, profile_json, profile_created_at, resolved_via, created_at, fetched_at)
    VALUES ($address, $name, $pseudonym, $profile_json, $profile_created_at, $resolved_via, $now, $now)
    ON CONFLICT(address) DO UPDATE SET
      name = excluded.name, pseudonym = excluded.pseudonym, profile_json = excluded.profile_json,
      profile_created_at = excluded.profile_created_at, resolved_via = excluded.resolved_via, fetched_at = excluded.fetched_at
  `).run({
    address,
    name: typeof profile?.name === "string" ? profile.name : null,
    pseudonym: typeof profile?.pseudonym === "string" ? profile.pseudonym : null,
    profile_json: profile ? JSON.stringify(profile) : null,
    profile_created_at: parseTime(profile?.createdAt),
    resolved_via: resolvedVia,
    now,
  });
}

// -> { address, resolvedVia, fromCache, name, pseudonym }
export async function resolveWallet(raw, { db, gamma, now = Math.floor(Date.now() / 1000), counters, refresh = false } = {}) {
  const parsed = parseQuery(raw);

  if (parsed.wallet) {
    const profile = await gamma.publicProfile(parsed.wallet, { counters });
    let address = parsed.wallet;
    let resolvedVia = "address";
    if (!profile) {
      resolvedVia = "address_unconfirmed";
    } else {
      const proxy = lower(profile.proxyWallet);
      if (ADDRESS.test(proxy) && proxy !== address) {
        // The input was the owner (EOA) address; activity is keyed on the proxy wallet.
        address = proxy;
        resolvedVia = "public_profile";
      }
    }
    db.transaction(() => upsertWallet(db, { address, profile, resolvedVia, now })).immediate();
    return { address, resolvedVia, fromCache: false, name: profile?.name ?? null, pseudonym: profile?.pseudonym ?? null };
  }

  const key = parsed.handle.toLowerCase();
  if (!refresh) {
    const cached = db.query(`
      SELECT a.address, a.resolved_via, w.name, w.pseudonym FROM wallet_aliases a JOIN wallets w ON w.address = a.address
      WHERE a.query = ? AND a.fetched_at >= ?`).get(key, now - ALIAS_TTL_SEC);
    if (cached) return { address: cached.address, resolvedVia: cached.resolved_via, fromCache: true, name: cached.name, pseudonym: cached.pseudonym };
  }

  const seen = new Set();
  const candidates = [];
  const found = await gamma.publicSearch(parsed.handle, { counters });
  // A full page may have cut off other matches, so "unique among the rows
  // returned" proves nothing about the profiles that were not returned.
  const pageFull = found.length >= PROFILE_SEARCH_LIMIT;
  for (const p of found) {
    const c = toCandidate(p);
    if (!ADDRESS.test(c.address) || seen.has(c.address)) continue;
    seen.add(c.address);
    candidates.push(c);
  }

  let chosen = candidates.filter(c => lower(c.name) === key);
  let resolvedVia = "search_exact";
  if (chosen.length === 0 && HEXISH.test(parsed.handle) && parsed.handle.length - 2 >= MIN_PREFIX_HEX_DIGITS) {
    // Profiles without a chosen username carry an address-like `name`, and their
    // polymarket.com URL shows a truncated form of it (e.g. /@0x1234abcd5678).
    // Accept a unique prefix match among address-like names only.
    chosen = candidates.filter(c => HEXISH.test(c.name ?? "") && lower(c.name).startsWith(key));
    resolvedVia = "search_address_prefix";
    if (chosen.length && pageFull) {
      throw new ResolveError(
        `Search returned a full page for "${parsed.handle}", so a prefix match cannot be shown to be unique. Pick one by address.`,
        { code: "ambiguous", candidates: chosen },
      );
    }
  }
  if (chosen.length > 1) {
    throw new ResolveError(`Several profiles match "${parsed.handle}". Pick one by address.`, { code: "ambiguous", candidates: chosen });
  }
  if (chosen.length === 0) {
    throw new ResolveError(
      candidates.length ? `No profile is named exactly "${parsed.handle}". Similar profiles are listed; pick one by address.` : `No Polymarket profile found for "${parsed.handle}".`,
      { code: candidates.length ? "ambiguous" : "not_found", candidates },
    );
  }

  const pick = chosen[0];
  const profile = await gamma.publicProfile(pick.address, { counters });
  if (!profile || lower(profile.proxyWallet) !== pick.address || lower(profile.name) !== lower(pick.name)) {
    throw new ResolveError(`Search pointed "${parsed.handle}" at ${pick.address}, but public-profile did not confirm it.`, { code: "unconfirmed", candidates: [pick] });
  }
  db.transaction(() => {
    upsertWallet(db, { address: pick.address, profile, resolvedVia, now });
    db.query(`
      INSERT INTO wallet_aliases (query, address, resolved_via, fetched_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(query) DO UPDATE SET address = excluded.address, resolved_via = excluded.resolved_via, fetched_at = excluded.fetched_at
    `).run(key, pick.address, resolvedVia, now);
  }).immediate();
  return { address: pick.address, resolvedVia, fromCache: false, name: profile.name ?? null, pseudonym: profile.pseudonym ?? null };
}

// Ensures a wallets row exists for an address without network calls (tests, status).
export function ensureWallet(db, address, { now = Math.floor(Date.now() / 1000), resolvedVia = "address_unconfirmed" } = {}) {
  db.query(`INSERT OR IGNORE INTO wallets (address, resolved_via, created_at, fetched_at) VALUES (?, ?, ?, ?)`).run(address, resolvedVia, now, now);
}
