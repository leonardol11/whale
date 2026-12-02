// The research server's request handler. Pure: everything is injected, so tests
// drive it with Request objects and need no socket and no network.
//
//   const handle = createHandler({ db, jobs, resolve, walletStatus, port, now });
//   const response = await handle(request, { remoteAddress });
//
// Security (docs/ARCHITECTURE.md section 5):
// - only loopback peers, and only Host 127.0.0.1:<port> or localhost:<port>;
// - a present Origin must be this server's origin; a present Sec-Fetch-Site must
//   be same-origin or none;
// - POST needs Content-Type application/json, a small body and valid JSON;
// - no Access-Control-* header ever, and OPTIONS is never answered with success;
// - every response is JSON or SSE with no-store and nosniff;
// - API text (handles, titles, error messages) leaves only inside JSON string
//   values, and each SSE data field is one JSON line, so embedded newlines cannot
//   forge events;
// - no stack traces or file paths in responses.

import { ResolveError } from "../sources/resolve.js";
import {
  fetchSiteAllowed, hostAllowed, isJsonContentType, isLoopback, isWallet, MAX_BODY_BYTES, MAX_QUERY_CHARS,
  originAllowed, parseSyncBody, publicMessage,
} from "./validate.js";

export const DEFAULT_HEARTBEAT_MS = 15_000;
const PREFIX = "/api/r/";
const WALLET_ROUTE = /^\/api\/r\/wallets\/([^/]+)\/(sync|status)$/;
// Errors from the HTTP client describe an upstream failure in our own words.
const UPSTREAM_ERRORS = new Set(["HttpError", "ApiRetiredError", "DeadlineError", "RetriesExhaustedError", "AbortedError"]);
const RESOLVE_STATUS = { invalid: 400, not_found: 404, ambiguous: 409, unconfirmed: 409 };

const BASE_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
});

// JSON.stringify never emits a raw CR or LF; U+2028/2029 are escaped as well so
// the line is plain in every consumer. Code points, so this file holds no invisible characters.
const LINE_SEP = String.fromCharCode(0x2028);
const PARA_SEP = String.fromCharCode(0x2029);
export function jsonLine(value) {
  let text;
  try {
    text = JSON.stringify(value === undefined ? null : value);
  } catch {
    text = JSON.stringify({ unserialisable: true });
  }
  return text.replaceAll(LINE_SEP, "\\u2028").replaceAll(PARA_SEP, "\\u2029");
}

function json(status, body, extra = {}) {
  return new Response(jsonLine(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...BASE_HEADERS, ...extra },
  });
}

const fail = (status, error, message, extra) => json(status, { error, message }, extra);

// Free text that can carry an error message is cleaned wherever it sits in a
// status, job or progress object, so a field added later is covered too.
const ERROR_KEYS = new Set(["error", "detail", "message"]);
function scrubErrors(v, key = "") {
  if (typeof v === "string") return ERROR_KEYS.has(key) ? publicMessage(v, 1000) : v;
  if (Array.isArray(v)) return v.map(x => scrubErrors(x, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubErrors(x, k)]));
  return v;
}

// A job summary as it leaves the server: error text cleaned of local paths.
function publicJob(job) {
  if (!job) return null;
  if (!job.error) return { ...job, progress: scrubErrors(job.progress) };
  return { ...job, progress: scrubErrors(job.progress), error: { ...job.error, name: publicMessage(job.error.name, 100), message: publicMessage(job.error.message, 1000) } };
}

const str = v => (typeof v === "string" ? v : null);

// Reads at most `max` bytes of body. -> { ok: true, text } | { ok: false, status, error, message }
async function readBody(request, max) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return { ok: false, status: 413, error: "too_large", message: `The body is limited to ${max} bytes.` };
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      try { await reader.cancel(); } catch {}
      return { ok: false, status: 413, error: "too_large", message: `The body is limited to ${max} bytes.` };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, status: 400, error: "invalid_body", message: "The body is not valid UTF-8." };
  }
}

export function createHandler({
  db, jobs, resolve, walletStatus, port, now = () => Math.floor(Date.now() / 1000),
  heartbeatMs = DEFAULT_HEARTBEAT_MS, maxBodyBytes = MAX_BODY_BYTES,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("createHandler: port must be an integer from 1 to 65535.");
  for (const [name, v] of [["jobs", jobs], ["resolve", resolve], ["walletStatus", walletStatus]]) {
    if (!v) throw new TypeError(`createHandler: ${name} is required.`);
  }

  const snapshot = wallet => ({ wallet, job: publicJob(jobs.get(wallet)), status: scrubErrors(walletStatus(db, wallet)) });

  function health() {
    return json(200, { ok: true, service: "whale-watch-research", time: now() });
  }

  async function resolveRoute(url) {
    const q = url.searchParams.get("q");
    if (q === null || q.trim() === "") return fail(400, "invalid", "Pass ?q= with a wallet address, a polymarket.com profile URL or a @handle.");
    if (q.length > MAX_QUERY_CHARS) return fail(400, "invalid", `The query is limited to ${MAX_QUERY_CHARS} characters.`);
    try {
      const r = await resolve(q);
      return json(200, {
        address: r.address, resolvedVia: str(r.resolvedVia), fromCache: r.fromCache === true, name: str(r.name), pseudonym: str(r.pseudonym),
      });
    } catch (error) {
      if (error instanceof ResolveError) {
        const status = RESOLVE_STATUS[error.code] ?? 400;
        const candidates = (Array.isArray(error.candidates) ? error.candidates : []).slice(0, 50)
          .map(c => ({ address: str(c?.address), name: str(c?.name), pseudonym: str(c?.pseudonym) }));
        return json(status, { error: String(error.code ?? "invalid"), message: publicMessage(error.message), candidates });
      }
      if (UPSTREAM_ERRORS.has(error?.name)) return fail(502, "upstream", publicMessage(error.message));
      throw error;
    }
  }

  async function syncRoute(request, wallet) {
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return fail(415, "unsupported_media_type", "POST requires Content-Type: application/json.");
    }
    const body = await readBody(request, maxBodyBytes);
    if (!body.ok) return fail(body.status, body.error, body.message);
    let parsed;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return fail(400, "invalid_json", "The body is not valid JSON.");
    }
    const opts = parseSyncBody(parsed);
    if (!opts.ok) return fail(400, "invalid_body", opts.message);
    const r = jobs.start(wallet, opts.options);
    if (!r.ok && r.closed) return fail(503, "shutting_down", "The server is shutting down; no new sync is started.");
    if (!r.ok) {
      return json(429, {
        error: "busy", message: `${r.running} sync job(s) already running (limit ${r.maxConcurrent}). Try again when one finishes.`,
        running: r.running, maxConcurrent: r.maxConcurrent,
      }, { "retry-after": "30" });
    }
    return json(202, { started: r.started, job: publicJob(r.job) });
  }

  function statusStream(request, wallet, first) {
    const enc = new TextEncoder();
    const signal = request.signal;
    let ctrl = null;
    let timer = null;
    let unsubscribe = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (unsubscribe) unsubscribe();
      if (timer) clearInterval(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const close = () => {
      cleanup();
      try { ctrl.close(); } catch {}
    };
    function onAbort() {
      close();
    }
    const write = text => {
      if (closed) return;
      try {
        ctrl.enqueue(enc.encode(text));
      } catch {
        cleanup();
      }
    };
    // Event names are constants; data is always exactly one JSON line.
    const send = (event, data) => write(`event: ${event}\ndata: ${jsonLine(data)}\n\n`);
    const finalStatus = () => {
      try {
        return snapshot(wallet);
      } catch {
        return { wallet, job: publicJob(jobs.get(wallet)), status: null, statusError: "Status is unavailable." };
      }
    };

    const stream = new ReadableStream({
      start(c) {
        ctrl = c;
        if (signal?.aborted) return close();
        signal?.addEventListener?.("abort", onAbort, { once: true });
        send("status", first);
        if (!jobs.isRunning(wallet)) return close();
        timer = setInterval(() => write(": keepalive\n\n"), heartbeatMs);
        unsubscribe = jobs.subscribe(wallet, ev => {
          if (closed) return;
          if (ev.type === "progress") {
            send("progress", scrubErrors(ev.data));
          } else if (ev.type === "done" || ev.type === "error") {
            send(ev.type, publicJob(ev.data));
            send("status", finalStatus());
            close();
          }
        });
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", ...BASE_HEADERS },
    });
  }

  function statusRoute(request, wallet) {
    const first = snapshot(wallet);
    const accept = request.headers.get("accept") ?? "";
    if (accept.toLowerCase().includes("text/event-stream")) return statusStream(request, wallet, first);
    return json(200, first);
  }

  async function route(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (!path.startsWith(PREFIX)) return fail(404, "not_found", "No such route.");
    if (method === "OPTIONS") return fail(405, "method_not_allowed", "Cross-origin requests are not supported.");

    if (path === "/api/r/health") return method === "GET" ? health() : fail(405, "method_not_allowed", "Use GET.", { allow: "GET" });
    if (path === "/api/r/resolve") return method === "GET" ? resolveRoute(url) : fail(405, "method_not_allowed", "Use GET.", { allow: "GET" });

    const m = path.match(WALLET_ROUTE);
    if (!m) return fail(404, "not_found", "No such route.");
    const [, wallet, action] = m;
    const want = action === "sync" ? "POST" : "GET";
    if (method !== want) return fail(405, "method_not_allowed", `Use ${want}.`, { allow: want });
    if (!isWallet(wallet)) return fail(400, "invalid_wallet", "The wallet must be 0x followed by 40 lowercase hex characters.");
    return action === "sync" ? syncRoute(request, wallet) : statusRoute(request, wallet);
  }

  return async function handle(request, { remoteAddress } = {}) {
    try {
      if (!isLoopback(remoteAddress)) return fail(403, "forbidden", "Only loopback connections are accepted.");
      if (!hostAllowed(request.headers.get("host"), port)) return fail(403, "forbidden", "Unexpected Host header.");
      if (!originAllowed(request.headers.get("origin"), port)) return fail(403, "forbidden", "Cross-origin requests are refused.");
      if (!fetchSiteAllowed(request.headers.get("sec-fetch-site"))) return fail(403, "forbidden", "Cross-site requests are refused.");
      return await route(request);
    } catch {
      return fail(500, "internal", "Internal error.");
    }
  };
}
