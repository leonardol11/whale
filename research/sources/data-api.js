// Thin client for the Polymarket Data API v2. All requests go through the shared http client.
import { HttpError } from "./http.js";

export const DATA_API_BASE = "https://data-api.polymarket.com";

export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function createDataApi(http, { base = DATA_API_BASE } = {}) {
  // One page of /v2/activity. `filters` are sent verbatim on every page (the
  // cursor does not carry them: verified 2026-11-30, a cursor is accepted with
  // different filters, so changing them mid-walk would silently change the result).
  async function activityPage({ user, filters, cursor = null, counters, signal, deadlineMs }) {
    const url = new URL("/v2/activity", base);
    url.searchParams.set("user", user);
    for (const [key, value] of Object.entries(filters)) url.searchParams.set(key, String(value));
    if (cursor) url.searchParams.set("cursor", cursor);
    const body = await http.getJson(url, { counters, signal, deadlineMs });
    if (!body || !Array.isArray(body.data) || typeof body.pagination !== "object" || body.pagination === null) {
      throw new ProtocolError(`/v2/activity returned an unexpected envelope (expected {data:[], pagination:{}}).`);
    }
    const { has_more: hasMore, next_cursor: nextCursor } = body.pagination;
    if (typeof hasMore !== "boolean") throw new ProtocolError("/v2/activity pagination.has_more is missing.");
    if (hasMore && (typeof nextCursor !== "string" || !nextCursor)) {
      throw new ProtocolError("/v2/activity says has_more=true but gave no next_cursor.");
    }
    if (!hasMore && nextCursor != null && nextCursor !== "") {
      throw new ProtocolError("/v2/activity says has_more=false but gave a next_cursor.");
    }
    return { rows: body.data, nextCursor: hasMore ? nextCursor : null };
  }

  // One page of /v2/positions. Same envelope and cursor rules as activity.
  async function positionsPage({ user, filters = {}, cursor = null, counters, signal, deadlineMs }) {
    const url = new URL("/v2/positions", base);
    url.searchParams.set("user", user);
    for (const [key, value] of Object.entries(filters)) url.searchParams.set(key, String(value));
    if (cursor) url.searchParams.set("cursor", cursor);
    const body = await http.getJson(url, { counters, signal, deadlineMs });
    if (!body || !Array.isArray(body.data) || typeof body.pagination !== "object" || body.pagination === null) {
      throw new ProtocolError(`/v2/positions returned an unexpected envelope (expected {data:[], pagination:{}}).`);
    }
    const { has_more: hasMore, next_cursor: nextCursor } = body.pagination;
    if (typeof hasMore !== "boolean") throw new ProtocolError("/v2/positions pagination.has_more is missing.");
    if (hasMore && (typeof nextCursor !== "string" || !nextCursor)) {
      throw new ProtocolError("/v2/positions says has_more=true but gave no next_cursor.");
    }
    return { rows: body.data, nextCursor: hasMore ? nextCursor : null };
  }

  // /v2/user-stats `data` object, or null when the API has none for the wallet (404).
  async function userStats({ user, counters, signal, deadlineMs }) {
    const url = new URL("/v2/user-stats", base);
    url.searchParams.set("user", user);
    const { status, json } = await http.request(url, { counters, signal, deadlineMs, allowStatus: [404] });
    if (status === 404) return null;
    if (!json || typeof json.data !== "object" || json.data === null || Array.isArray(json.data)) {
      throw new ProtocolError("/v2/user-stats returned an unexpected envelope (expected {data:{}}).");
    }
    return json.data;
  }

  // /v2/tokens for up to MAX_CONDITIONS_PER_TOKENS_CALL condition ids. The ids go
  // in ONE comma-joined `condition` value; repeated params return HTTP 400
  // (probed 2026-12-01, the opposite of Gamma's condition_ids).
  async function tokensByConditions(conditionIds, { counters, signal, deadlineMs } = {}) {
    if (conditionIds.length === 0 || conditionIds.length > MAX_CONDITIONS_PER_TOKENS_CALL) {
      throw new Error(`Between 1 and ${MAX_CONDITIONS_PER_TOKENS_CALL} condition ids per /v2/tokens call.`);
    }
    const url = new URL("/v2/tokens", base);
    url.searchParams.set("condition", conditionIds.join(","));
    const body = await http.getJson(url, { counters, signal, deadlineMs });
    if (!body || !Array.isArray(body.data)) throw new ProtocolError("/v2/tokens returned an unexpected envelope (expected {data:[]}).");
    return body.data;
  }

  return { activityPage, positionsPage, userStats, tokensByConditions };
}

export const MAX_CONDITIONS_PER_TOKENS_CALL = 10;

// A 400 on a request that carried a cursor is treated as "cursor rejected"
// (live API: HTTP 400 {"error":"invalid cursor","code":"invalid_request"}).
export function isCursorRejection(error) {
  return error instanceof HttpError && error.status === 400;
}
