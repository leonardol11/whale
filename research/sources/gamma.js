// Thin client for the Gamma API. All requests go through the shared http client.
import { ProtocolError } from "./data-api.js";

export const GAMMA_BASE = "https://gamma-api.polymarket.com";
export const MAX_IDS_PER_MARKETS_CALL = 40;
// Profiles requested per public-search call. A response this long may be truncated.
export const PROFILE_SEARCH_LIMIT = 10;

export function createGamma(http, { base = GAMMA_BASE } = {}) {
  // Gamma wants repeated `condition_ids` params; a comma-joined value returns
  // an empty list (verified 2026-11-30). `closed` defaults to false, so callers
  // query once with closed=true and once with closed=false.
  async function marketsByConditionIds(conditionIds, { closed, counters, signal } = {}) {
    if (conditionIds.length > MAX_IDS_PER_MARKETS_CALL) {
      throw new Error(`At most ${MAX_IDS_PER_MARKETS_CALL} condition ids per Gamma /markets call.`);
    }
    const url = new URL("/markets", base);
    for (const id of conditionIds) url.searchParams.append("condition_ids", id);
    url.searchParams.set("closed", closed ? "true" : "false");
    url.searchParams.set("include_tag", "true");
    url.searchParams.set("limit", "100");
    const body = await http.getJson(url, { counters, signal });
    if (!Array.isArray(body)) throw new ProtocolError("Gamma /markets returned something other than an array.");
    return body;
  }

  async function publicSearch(q, { counters, signal } = {}) {
    const url = new URL("/public-search", base);
    url.searchParams.set("q", q);
    url.searchParams.set("search_profiles", "true");
    url.searchParams.set("limit_per_type", String(PROFILE_SEARCH_LIMIT));
    const body = await http.getJson(url, { counters, signal });
    return Array.isArray(body?.profiles) ? body.profiles : [];
  }

  // Returns the profile, or null when Gamma has none (404) for that address.
  async function publicProfile(address, { counters, signal } = {}) {
    const url = new URL("/public-profile", base);
    url.searchParams.set("address", address);
    const { status, json } = await http.request(url, { counters, signal, allowStatus: [404] });
    if (status === 404) return null;
    if (!json || typeof json !== "object") throw new ProtocolError("Gamma /public-profile returned an unexpected body.");
    return json;
  }

  return { marketsByConditionIds, publicSearch, publicProfile };
}
