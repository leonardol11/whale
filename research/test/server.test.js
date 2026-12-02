// The research server's handler, driven with Request objects: no socket, no network.
import { afterEach, describe, expect, test } from "bun:test";
import { createHandler, jsonLine } from "../api/routes.js";
import { isLoopback, parseServerArgs, publicMessage } from "../api/validate.js";
import { ResolveError } from "../sources/resolve.js";
import { createJobs } from "../sync/jobs.js";
import { tempDb } from "./helpers.js";

const PORT = 8778;
const W = "0x" + "ab".repeat(20);
const W2 = "0x" + "cd".repeat(20);
const W3 = "0x" + "ef".repeat(20);
const BASE = `http://127.0.0.1:${PORT}`;
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

function controllableRun() {
  const calls = [];
  const run = ({ wallet, options, onProgress, signal }) => new Promise((resolve, reject) => {
    calls.push({ wallet, options, onProgress, signal, resolve, reject });
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  return { run, calls, last: () => calls.at(-1) };
}

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

function setup({ resolve, walletStatus, heartbeatMs = 60_000, maxConcurrent = 2 } = {}) {
  const t = tempDb();
  const c = controllableRun();
  const jobs = createJobs({ run: c.run, now: () => 1000, maxConcurrent });
  const statusCalls = [];
  const handle = createHandler({
    db: t.db, jobs, port: PORT, now: () => 1234, heartbeatMs,
    resolve: resolve ?? (async q => ({ address: W, resolvedVia: "address", fromCache: false, name: "n", pseudonym: "p", extra: "dropped", q })),
    walletStatus: walletStatus ?? ((db, wallet) => {
      statusCalls.push(wallet);
      return { wallet, rows: null, note: "line one\nline two", calls: statusCalls.length };
    }),
  });
  cleanups.push(async () => {
    await jobs.abortAll();
    t.cleanup();
  });
  return { handle, jobs, c, statusCalls, db: t.db };
}

// A request that passes every check unless a test overrides one thing.
function req(path, { method = "GET", headers = {}, body, signal } = {}) {
  const h = new Headers({ host: `127.0.0.1:${PORT}` });
  if (method === "POST") h.set("content-type", "application/json");
  for (const [k, v] of Object.entries(headers)) {
    if (v === null) h.delete(k);
    else h.set(k, v);
  }
  return new Request(BASE + path, { method, headers: h, body, signal });
}

// Every response, whatever its status, must carry these headers and no CORS header.
function checkHeaders(res) {
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  for (const [k] of res.headers) expect(k.toLowerCase().startsWith("access-control-")).toBe(false);
  const ct = res.headers.get("content-type") ?? "";
  expect(ct.startsWith("application/json") || ct.startsWith("text/event-stream")).toBe(true);
}

async function call(handle, request, remoteAddress = "127.0.0.1") {
  const res = await handle(request, { remoteAddress });
  checkHeaders(res);
  const ct = res.headers.get("content-type");
  const body = ct.startsWith("application/json") ? await res.json() : null;
  return { res, status: res.status, body };
}

// Reads an SSE response to its end (or until `until` returns true) -> { text, events }
async function readSse(res, { until, onChunk } = {}) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    if (onChunk) await onChunk(text);
    if (until && until(text)) {
      await reader.cancel();
      break;
    }
  }
  return { text, events: parseSse(text) };
}

function parseSse(text) {
  const events = [];
  for (const block of text.split("\n\n")) {
    if (!block.trim()) continue;
    const lines = block.split("\n");
    if (lines.every(l => l.startsWith(":"))) {
      events.push({ comment: true });
      continue;
    }
    const ev = { event: null, data: [] };
    for (const l of lines) {
      if (l.startsWith("event: ")) ev.event = l.slice(7);
      else if (l.startsWith("data: ")) ev.data.push(l.slice(6));
      else if (!l.startsWith(":")) ev.other = l;
    }
    events.push(ev);
  }
  return events;
}

const SYNC_BODY = JSON.stringify({ full: true });

describe("research server: routes", () => {
  test("health", async () => {
    const { handle } = setup();
    const { status, body } = await call(handle, req("/api/r/health"));
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, service: "whale-watch-research", time: 1234 });
  });

  test("unknown paths are 404, wrong methods are 405", async () => {
    const { handle } = setup();
    expect((await call(handle, req("/"))).status).toBe(404);
    expect((await call(handle, req("/index.html"))).status).toBe(404);
    expect((await call(handle, req("/api/r/nope"))).status).toBe(404);
    expect((await call(handle, req(`/api/r/wallets/${W}/status/`))).status).toBe(404);
    expect((await call(handle, req(`/api/r/wallets/${W}/other`))).status).toBe(404);
    expect((await call(handle, req("/api/r/health", { method: "POST", body: "{}" }))).status).toBe(405);
    expect((await call(handle, req("/api/r/resolve?q=x", { method: "DELETE" }))).status).toBe(405);
    expect((await call(handle, req(`/api/r/wallets/${W}/sync`))).status).toBe(405);
    expect((await call(handle, req(`/api/r/wallets/${W}/status`, { method: "POST", body: "{}" }))).status).toBe(405);
  });

  test("wallet must be lowercase 0x + 40 hex", async () => {
    const { handle } = setup();
    for (const bad of [W.toUpperCase().replace("0X", "0x"), W.slice(0, -1), W + "0", "0x" + "g".repeat(40), "%30x" + "ab".repeat(20), "@someone"]) {
      const { status, body } = await call(handle, req(`/api/r/wallets/${bad}/status`));
      expect(status).toBe(400);
      expect(body.error).toBe("invalid_wallet");
    }
  });

  test("resolve: success returns only the resolved fields", async () => {
    let seen;
    const { handle } = setup({ resolve: async q => { seen = q; return { address: W, resolvedVia: "search_exact", fromCache: true, name: "N", pseudonym: "P", secret: 1 }; } });
    const { status, body } = await call(handle, req("/api/r/resolve?q=%40someone"));
    expect(status).toBe(200);
    expect(seen).toBe("@someone");
    expect(body).toEqual({ address: W, resolvedVia: "search_exact", fromCache: true, name: "N", pseudonym: "P" });
  });

  test("resolve: missing or overlong q is 400", async () => {
    const { handle } = setup();
    expect((await call(handle, req("/api/r/resolve"))).status).toBe(400);
    expect((await call(handle, req("/api/r/resolve?q=%20"))).status).toBe(400);
    expect((await call(handle, req("/api/r/resolve?q=" + "a".repeat(501)))).status).toBe(400);
  });

  test("resolve: ResolveError codes map to 400 / 404 / 409 with candidates", async () => {
    const cands = [{ address: W, name: "Evil\r\nSet-Cookie: x=1", pseudonym: null, extra: "no" }];
    for (const [code, want] of [["invalid", 400], ["not_found", 404], ["ambiguous", 409], ["unconfirmed", 409]]) {
      const { handle } = setup({ resolve: async () => { throw new ResolveError(`msg ${code}\r\nX-Injected: 1`, { code, candidates: cands }); } });
      const { res, status, body } = await call(handle, req("/api/r/resolve?q=x"));
      expect(status).toBe(want);
      expect(body.error).toBe(code);
      expect(body.message).toBe(`msg ${code}\r\nX-Injected: 1`);
      expect(body.candidates).toEqual([{ address: W, name: "Evil\r\nSet-Cookie: x=1", pseudonym: null }]);
      expect(res.headers.get("x-injected")).toBeNull();
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  test("resolve: upstream errors are 502; unexpected errors are 500 with no detail", async () => {
    const up = setup({ resolve: async () => { throw Object.assign(new Error("data-api.polymarket.com/v2/activity: HTTP 503"), { name: "RetriesExhaustedError" }); } });
    const a = await call(up.handle, req("/api/r/resolve?q=x"));
    expect(a.status).toBe(502);
    expect(a.body.message).toContain("HTTP 503");
    const bug = setup({ resolve: async () => { throw new TypeError("cannot read x at /Users/someone/secret/file.js:10"); } });
    const b = await call(bug.handle, req("/api/r/resolve?q=x"));
    expect(b.status).toBe(500);
    expect(JSON.stringify(b.body)).not.toContain("/Users");
    expect(JSON.stringify(b.body)).not.toContain("secret");
  });

  test("sync: 202 with the job summary; a second POST returns the same running job", async () => {
    const { handle, c } = setup();
    const first = await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: JSON.stringify({ full: true, allowShrink: false }) }));
    expect(first.status).toBe(202);
    expect(first.body.started).toBe(true);
    expect(first.body.job).toMatchObject({ wallet: W, state: "running", options: { full: true, allowShrink: false }, startedAt: 1000, finishedAt: null, progress: null, error: null });
    expect(c.last().options).toEqual({ full: true, allowShrink: false });
    const again = await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    expect(again.status).toBe(202);
    expect(again.body.started).toBe(false);
    expect(again.body.job.id).toBe(first.body.job.id);
    expect(c.calls.length).toBe(1);
  });

  test("sync: busy is 429", async () => {
    const { handle } = setup({ maxConcurrent: 1 });
    expect((await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }))).status).toBe(202);
    const r = await call(handle, req(`/api/r/wallets/${W2}/sync`, { method: "POST", body: "{}" }));
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ error: "busy", running: 1, maxConcurrent: 1 });
  });

  test("sync: body validation", async () => {
    const { handle, c } = setup();
    const post = body => call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body }));
    for (const body of ["", "not json", "[]", "null", "1", '{"full":"yes"}', '{"full":1}', '{"allowShrink":null}', '{"other":true}', '{"full":true,"x":1}']) {
      const r = await post(body);
      expect([r.status, body]).toEqual([400, body]);
    }
    expect((await post(Buffer.from([0x7b, 0xff, 0x7d]))).status).toBe(400); // not UTF-8
    expect(c.calls.length).toBe(0);
  });

  test("sync: body size is capped, with or without a Content-Length header", async () => {
    const { handle, c } = setup();
    const big = JSON.stringify({ full: true, pad: "x".repeat(5000) });
    const declared = await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: big, headers: { "content-length": String(big.length) } }));
    expect(declared.status).toBe(413);
    const stream = new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode(big)); ctl.close(); } });
    const streamed = await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: stream, headers: { "content-length": null } }));
    expect(streamed.status).toBe(413);
    expect(c.calls.length).toBe(0);
  });

  test("status JSON: wallet, job and the injected status", async () => {
    const { handle, statusCalls } = setup();
    const { status, body } = await call(handle, req(`/api/r/wallets/${W}/status`));
    expect(status).toBe(200);
    expect(body).toEqual({ wallet: W, job: null, status: { wallet: W, rows: null, note: "line one\nline two", calls: 1 } });
    expect(statusCalls).toEqual([W]);
  });

  test("a failed job's error is reported without local file paths", async () => {
    const { handle, c } = setup();
    await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    c.last().reject(Object.assign(new Error("ENOENT: open '/Users/someone/data/x.db' failed; title \"A\nB\""), { name: "SqliteError" }));
    await tick();
    const { body } = await call(handle, req(`/api/r/wallets/${W}/status`));
    expect(body.job.state).toBe("error");
    expect(body.job.error.name).toBe("SqliteError");
    expect(body.job.error.message).not.toContain("/Users");
    expect(body.job.error.message).toContain("<path>");
    expect(body.job.error.message).toContain('title "A\nB"');
  });
});

describe("research server: security", () => {
  const okPost = (headers = {}) => req(`/api/r/wallets/${W}/sync`, { method: "POST", body: SYNC_BODY, headers });

  test("baseline: a request that follows every rule succeeds", async () => {
    const { handle } = setup();
    expect((await call(handle, okPost({ origin: BASE, "sec-fetch-site": "same-origin" }))).status).toBe(202);
  });

  test("refuses non-loopback remote addresses", async () => {
    const { handle, c } = setup();
    for (const ip of ["10.0.0.1", "192.168.1.5", "::ffff:10.0.0.1", "128.0.0.1", "127.0.0.256", "::2", "", undefined, null, "fe80::1"]) {
      const res = await handle(okPost(), { remoteAddress: ip });
      checkHeaders(res);
      expect([ip, res.status]).toEqual([ip, 403]);
    }
    expect((await handle(okPost())).status).toBe(403); // no connection info at all
    expect((await call(handle, req("/api/r/health"), "10.0.0.1")).status).toBe(403);
    expect(c.calls.length).toBe(0);
    for (const ip of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1", "::FFFF:127.0.0.9"]) expect(isLoopback(ip)).toBe(true);
    expect((await call(handle, req("/api/r/health"), "::1")).status).toBe(200);
  });

  test("refuses a Host header that is not this server (DNS rebinding)", async () => {
    const { handle, c } = setup();
    for (const host of ["evil.example:8778", "127.0.0.1:8779", "localhost", "127.0.0.1", "127.0.0.1:8778.evil.example", "[::1]:8778", null]) {
      const r = await call(handle, okPost({ host }));
      expect([host, r.status]).toEqual([host, 403]);
    }
    expect(c.calls.length).toBe(0);
    expect((await call(handle, req("/api/r/health", { headers: { host: "localhost:8778" } }))).status).toBe(200);
    expect((await call(handle, req("/api/r/health", { headers: { host: "LOCALHOST:8778" } }))).status).toBe(200);
  });

  test("refuses a cross-origin Origin header, on POST and GET", async () => {
    const { handle, c } = setup();
    for (const origin of ["http://evil.example", "null", "https://127.0.0.1:8778", "http://127.0.0.1:8779", "http://127.0.0.1:8778/", "http://localhost.evil:8778"]) {
      const r = await call(handle, okPost({ origin }));
      expect([origin, r.status]).toEqual([origin, 403]);
    }
    expect((await call(handle, req("/api/r/resolve?q=x", { headers: { origin: "http://evil.example" } }))).status).toBe(403);
    expect(c.calls.length).toBe(0);
    expect((await call(handle, okPost({ origin: `http://localhost:${PORT}` }))).status).toBe(202);
  });

  test("refuses Sec-Fetch-Site other than same-origin or none", async () => {
    const { handle, c } = setup();
    for (const site of ["cross-site", "same-site", "bogus"]) {
      const r = await call(handle, okPost({ "sec-fetch-site": site }));
      expect([site, r.status]).toEqual([site, 403]);
    }
    expect(c.calls.length).toBe(0);
    expect((await call(handle, okPost({ "sec-fetch-site": "none" }))).status).toBe(202);
  });

  test("POST requires Content-Type: application/json", async () => {
    const { handle, c } = setup();
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx", null]) {
      const r = await call(handle, okPost({ "content-type": ct }));
      expect([ct, r.status]).toEqual([ct, 415]);
    }
    expect(c.calls.length).toBe(0);
    expect((await call(handle, okPost({ "content-type": "application/json; charset=utf-8" }))).status).toBe(202);
  });

  test("never answers a preflight with success and never sends CORS headers", async () => {
    const { handle } = setup();
    const r = await call(handle, req(`/api/r/wallets/${W}/sync`, {
      method: "OPTIONS",
      headers: { origin: BASE, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    }));
    expect(r.status).toBe(405);
    const r2 = await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "OPTIONS", headers: { origin: "http://evil.example" } }));
    expect(r2.status).toBe(403);
  });

  test("an injected status function that throws gives a bare 500", async () => {
    const { handle } = setup({ walletStatus: () => { throw new Error("SQLITE at /Users/x/research.db"); } });
    const r = await call(handle, req(`/api/r/wallets/${W}/status`));
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: "internal", message: "Internal error." });
  });

  test("publicMessage strips absolute paths but keeps API host paths", () => {
    expect(publicMessage("at /Users/a/b/c.js:1:2 and file:///tmp/x/y")).toBe("at <path> and <path>");
    expect(publicMessage("data-api.polymarket.com/v2/activity: HTTP 500")).toBe("data-api.polymarket.com/v2/activity: HTTP 500");
    expect(publicMessage("x".repeat(600)).length).toBe(500);
  });
});

describe("research server: SSE status", () => {
  const sseReq = (wallet = W, signal) => req(`/api/r/wallets/${wallet}/status`, { headers: { accept: "text/event-stream" }, signal });

  test("no running job: one status event, then the stream ends", async () => {
    const { handle } = setup();
    const res = await handle(sseReq(), { remoteAddress: "127.0.0.1" });
    checkHeaders(res);
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    const { events } = await readSse(res);
    expect(events.map(e => e.event)).toEqual(["status"]);
    expect(JSON.parse(events[0].data[0])).toMatchObject({ wallet: W, job: null, status: { note: "line one\nline two" } });
  });

  test("order: status, replayed and live progress, done, final status; every data field is one JSON line", async () => {
    const { handle, c } = setup();
    await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    const run = c.last();
    run.onProgress({ phase: "activity", stream: "activity", mode: "backfill", page: 1, rows: 1000, lastTs: 5 });
    const evil = { phase: "markets", done: 1, total: 2, title: "x\n\nevent: done\ndata: {\"forged\":true}\n\ndata: y\r\nid: 9\rretry: 1", "u2028": "a" + LS + "b" + PS + "c" };
    const res = await handle(sseReq(), { remoteAddress: "127.0.0.1" });
    let sent = false;
    const { text, events } = await readSse(res, {
      onChunk: async () => {
        if (sent) return;
        sent = true;
        run.onProgress(evil);
        run.onProgress({ phase: "new-phase", anything: [1, { deep: null }] });
        run.resolve({ runId: 3, wallet: W, counters: { requests: 2 } });
      },
    });
    const real = events.filter(e => !e.comment);
    expect(real.map(e => e.event)).toEqual(["status", "progress", "progress", "progress", "done", "status"]);
    for (const e of real) {
      expect(e.data.length).toBe(1);
      expect(e.other).toBeUndefined();
    }
    expect(JSON.parse(real[0].data[0]).job.state).toBe("running");
    expect(JSON.parse(real[1].data[0])).toEqual({ phase: "activity", stream: "activity", mode: "backfill", page: 1, rows: 1000, lastTs: 5 });
    expect(JSON.parse(real[2].data[0])).toEqual(evil);
    expect(JSON.parse(real[3].data[0])).toEqual({ phase: "new-phase", anything: [1, { deep: null }] });
    expect(JSON.parse(real[4].data[0])).toMatchObject({ state: "ok", result: { runId: 3 } });
    expect(JSON.parse(real[5].data[0]).job.state).toBe("ok");
    // No raw CR, and no line outside our own event/data/comment lines.
    expect(text.includes("\r")).toBe(false);
    for (const line of text.split("\n")) expect(line === "" || /^(event: (status|progress|done|error)|data: [[{"n0-9tf]|:)/.test(line)).toBe(true);
    expect(text).not.toContain(LS);
  });

  test("a failing job sends an error event with the cleaned error, then a final status", async () => {
    const { handle, c } = setup();
    await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    const res = await handle(sseReq(), { remoteAddress: "127.0.0.1" });
    let sent = false;
    const { events } = await readSse(res, {
      onChunk: async () => {
        if (sent) return;
        sent = true;
        c.last().reject(Object.assign(new Error("refused\nevent: done at /Users/a/b.js"), { name: "ShrinkGuardError" }));
      },
    });
    const real = events.filter(e => !e.comment);
    expect(real.map(e => e.event)).toEqual(["status", "error", "status"]);
    const err = JSON.parse(real[1].data[0]);
    expect(err.state).toBe("error");
    expect(err.error.name).toBe("ShrinkGuardError");
    expect(err.error.message).toBe("refused\nevent: done at <path>");
  });

  test("heartbeat comments are sent while a job runs", async () => {
    const { handle, c } = setup({ heartbeatMs: 5 });
    await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    const res = await handle(sseReq(), { remoteAddress: "127.0.0.1" });
    const { text } = await readSse(res, { until: t => (t.match(/: keepalive/g) ?? []).length >= 2 });
    expect(text).toContain(": keepalive\n\n");
    expect(c.calls.length).toBe(1);
  });

  test("client abort unsubscribes and stops the heartbeat", async () => {
    const { handle, jobs, c } = setup({ heartbeatMs: 5 });
    await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    const ac = new AbortController();
    const res = await handle(sseReq(W, ac.signal), { remoteAddress: "127.0.0.1" });
    const reader = res.body.getReader();
    await reader.read();
    expect(jobs.listenerCount(W)).toBe(1);
    ac.abort();
    await tick(1);
    expect(jobs.listenerCount(W)).toBe(0);
    // Drain whatever was queued before the abort; the stream must end and stay ended.
    let ended = false;
    for (let i = 0; i < 50 && !ended; i++) ended = (await reader.read()).done;
    expect(ended).toBe(true);
    expect(() => c.last().onProgress({ phase: "activity" })).not.toThrow();
  });

  test("a reader that cancels the stream also unsubscribes", async () => {
    const { handle, jobs } = setup({ heartbeatMs: 5 });
    await call(handle, req(`/api/r/wallets/${W3}/sync`, { method: "POST", body: "{}" }));
    const res = await handle(sseReq(W3), { remoteAddress: "127.0.0.1" });
    const reader = res.body.getReader();
    await reader.read();
    expect(jobs.listenerCount(W3)).toBe(1);
    await reader.cancel();
    expect(jobs.listenerCount(W3)).toBe(0);
  });

  test("jsonLine never emits a raw line break", () => {
    const value = { a: "x\ny\rz" + LS + PS, b: undefined };
    const line = jsonLine(value);
    expect(/[\r\n]/.test(line) || line.includes(LS) || line.includes(PS)).toBe(false);
    expect(JSON.parse(line)).toEqual({ a: "x\ny\rz" + LS + PS });
    expect(jsonLine({ c: 10n })).toBe('{"unserialisable":true}');
    expect(jsonLine(undefined)).toBe("null");
  });
});

describe("research-server.js argv", () => {
  test("defaults, valid values and refusals", () => {
    const o = { defaultPort: 8778 };
    expect(parseServerArgs([], o)).toEqual({ port: 8778, db: undefined });
    expect(parseServerArgs(["--port", "9001", "--db", "/x/y.db"], o)).toEqual({ port: 9001, db: "/x/y.db" });
    for (const bad of [["--port"], ["--port", "0"], ["--port", "65536"], ["--port", "80a"], ["--port", "-1"], ["--port", "1e3"], ["--db"], ["--db", "--port"], ["--host", "0.0.0.0"]]) {
      expect(() => parseServerArgs(bad, o)).toThrow();
    }
  });

  test("the entrypoint binds 127.0.0.1 explicitly and starts only as the main module", async () => {
    const src = await Bun.file(new URL("../../research-server.js", import.meta.url)).text();
    expect(src).toContain('export const HOSTNAME = "127.0.0.1"');
    expect(src).toContain("hostname: HOSTNAME");
    expect(src).toContain("if (import.meta.main) await main();");
    expect(src).not.toMatch(/<html|\.html|serveStatic|static:/i);
  });
});
