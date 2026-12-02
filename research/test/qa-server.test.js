// QA/Security review of the research server (research-server.js, api/routes.js,
// api/validate.js, sync/jobs.js). Handler-level only: Request objects, no socket,
// no network. Tests named "FINDING" are expected to FAIL until the defect is
// fixed; the others pin behaviour the review checked and found sound.
import { afterEach, describe, expect, test } from "bun:test";
import { createHandler } from "../api/routes.js";
import { publicMessage } from "../api/validate.js";
import { walletStatus } from "../sync/status.js";
import { createJobs } from "../sync/jobs.js";
import { tempDb } from "./helpers.js";

const PORT = 8778;
const BASE = `http://127.0.0.1:${PORT}`;
const W = "0x" + "ab".repeat(20);
const W2 = "0x" + "cd".repeat(20);
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

function controllableRun() {
  const calls = [];
  const run = a => new Promise((resolve, reject) => {
    calls.push({ ...a, resolve, reject });
    a.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  return { run, calls, last: () => calls.at(-1) };
}

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

function setup({ run, status, resolve } = {}) {
  const t = tempDb();
  const c = controllableRun();
  const jobs = createJobs({ run: run ?? c.run, now: () => 1000 });
  const resolveCalls = [];
  const handle = createHandler({
    db: t.db, jobs, port: PORT, now: () => 1234, heartbeatMs: 60_000,
    resolve: resolve ?? (async q => { resolveCalls.push(q); return { address: W, resolvedVia: "address", fromCache: false, name: null, pseudonym: null }; }),
    walletStatus: status ?? (() => ({ stub: true })),
  });
  cleanups.push(async () => {
    await jobs.abortAll();
    t.cleanup();
  });
  return { handle, jobs, c, db: t.db, resolveCalls };
}

function req(path, { method = "GET", headers = {}, body } = {}) {
  const h = new Headers({ host: `127.0.0.1:${PORT}` });
  if (method === "POST") h.set("content-type", "application/json");
  for (const [k, v] of Object.entries(headers)) {
    if (v === null) h.delete(k);
    else h.set(k, v);
  }
  return new Request(BASE + path, { method, headers: h, body });
}

const call = (handle, request) => handle(request, { remoteAddress: "127.0.0.1" });

describe("QA research server: findings (expected to fail until fixed)", () => {
  // routes.js:111 sends walletStatus() output as is; status.js:14 and :47 copy
  // sync_state.error and sync_runs.error, which pipeline.js:62 and
  // wallet-sync.js:496 fill with raw error text. publicJob() cleans job.error,
  // so the same error leaks through the other field.
  test("FINDING: status.lastRun.error and streams[].error are not scrubbed of local paths", async () => {
    const leak = "SqliteError: unable to open '/Users/someone/private/research.db' for writing";
    const { handle, c, db } = setup({
      status: walletStatus,
      run: a => new Promise((resolve, reject) => {
        // What pipeline.js does on failure: record the run's error, then rethrow.
        db.query("INSERT INTO wallets (address, resolved_via, created_at, fetched_at) VALUES (?, 'address', 1, 1)").run(a.wallet);
        db.query("INSERT INTO sync_runs (wallet, kind, started_at, finished_at, status, error) VALUES (?, 'sync', 1, 2, 'error', ?)").run(a.wallet, leak);
        db.query(`INSERT INTO sync_state (wallet, stream, status, filters_json, walk_start, error, updated_at)
                  VALUES (?, 'activity', 'backfilling', '{}', 1, ?, 2)`).run(a.wallet, leak.slice(13));
        reject(Object.assign(new Error(leak.slice(13)), { name: "SqliteError" }));
      }),
    });
    expect((await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }))).status).toBe(202);
    await tick();
    const body = await (await call(handle, req(`/api/r/wallets/${W}/status`))).json();
    expect(body.job.error.message).not.toContain("/Users/"); // cleaned: passes
    expect(body.status.lastRun.error).not.toContain("/Users/"); // raw: fails
    expect(body.status.streams[0].error).not.toContain("/Users/");
    void c;
  });

  // Added after the engine was wired into the sync: its error text travels in
  // progress events, the job's last progress and the completeness checks.
  test("engine error text in progress events and completeness checks is scrubbed of local paths", async () => {
    const leak = "SqliteError: unable to open '/Users/someone/private/research.db'";
    const { handle, c } = setup({
      status: () => ({ wallet: W, known: true, streams: [], lastRun: null, completeness: { checks: [{ id: "cash_flow_identity", detail: "The engine did not finish: " + leak }] } }),
    });
    await call(handle, req("/api/r/wallets/" + W + "/sync", { method: "POST", body: "{}" }));
    c.last().onProgress({ phase: "engine", error: leak });
    const json = await (await call(handle, req("/api/r/wallets/" + W + "/status"))).text();
    const stream = await call(handle, req("/api/r/wallets/" + W + "/status", { headers: { accept: "text/event-stream" } }));
    c.last().resolve({ runId: 1 });
    const sse = await stream.text();
    expect(sse).toContain("event: progress");
    expect(sse).toContain("did not finish");
    expect(json).not.toContain("/Users/");
    expect(sse).not.toContain("/Users/");
  });

  // validate.js:87 only treats a path as a path after start-of-text, whitespace,
  // a quote, "(", "=" or ":".
  test("FINDING: publicMessage misses absolute paths after , [ ` < {", () => {
    for (const s of ["open,/Users/someone/a/b.db", "[/Users/someone/a]", "`/Users/someone/a.db`", "at </Users/someone/x.js:1>", "{/Users/someone/x}"]) {
      expect([s, publicMessage(s).includes("/Users/")]).toEqual([s, false]);
    }
  });

  // jobs.js:176-184 aborts the jobs running at that moment but leaves start()
  // open; research-server.js:86-90 keeps serving for up to 10s, then closes the
  // DB and exits under any job started in that window.
  test("FINDING: a sync can start after abortAll() (during shutdown) and is never aborted", async () => {
    const { handle, jobs, c } = setup();
    const settled = jobs.abortAll("server received SIGINT");
    const r = await call(handle, req(`/api/r/wallets/${W2}/sync`, { method: "POST", body: "{}" }));
    await settled;
    expect(r.status).not.toBe(202); // today: 202, a fresh job
    expect(c.calls.length).toBe(0);
  });

  // jobs.js:95-96: describeError reads error.name / String(error); if that throws,
  // the rejection handler at jobs.js:129 throws, finish() never runs, the job
  // stays "running" forever (holding a concurrency slot and the wallet) and
  // job.promise rejects unhandled, which ends a Bun 1.3 process (verified in a
  // scratch script). abortAll() is called first here only so that the rejection
  // is handled and the test runner survives.
  test("FINDING: a rejection value that cannot be described leaves the job running forever", async () => {
    const jobs = createJobs({ run: async () => { throw Object.create(null); } });
    jobs.start(W);
    await jobs.abortAll();
    expect(jobs.isRunning(W)).toBe(false);
  });

  test("FINDING: an error whose name getter throws also leaves the job running", async () => {
    const jobs = createJobs({ run: async () => { throw { get name() { throw new Error("getter"); }, message: "m" }; } });
    jobs.start(W);
    await jobs.abortAll();
    expect(jobs.isRunning(W)).toBe(false);
  });
});

describe("QA research server: browser-shaped cross-origin requests are refused", () => {
  const foreign = "https://evil.example";
  const sse = { accept: "text/event-stream" };
  const cases = [
    ["fetch POST from a foreign page", `/api/r/wallets/${W}/sync`, "POST", { origin: foreign, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }],
    ["form POST text/plain from a foreign page", `/api/r/wallets/${W}/sync`, "POST", { origin: foreign, "content-type": "text/plain", "sec-fetch-site": "cross-site" }],
    ["form POST in an old browser (Origin only)", `/api/r/wallets/${W}/sync`, "POST", { origin: foreign, "content-type": "application/x-www-form-urlencoded" }],
    ["form POST with Origin: null (sandboxed iframe)", `/api/r/wallets/${W}/sync`, "POST", { origin: "null" }],
    ["SSE stream opened from a foreign page", `/api/r/wallets/${W}/status`, "GET", { ...sse, origin: foreign, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }],
    ["SSE stream opened in an old browser (Origin only)", `/api/r/wallets/${W}/status`, "GET", { ...sse, origin: foreign }],
    ["img/script GET from a foreign page", "/api/r/resolve?q=%40x", "GET", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }],
    ["top-level navigation from a foreign page", `/api/r/wallets/${W}/status`, "GET", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }],
    ["DNS rebinding: same-origin to the attacker's name", "/api/r/resolve?q=%40x", "GET", { host: `evil.example:${PORT}`, "sec-fetch-site": "same-origin" }],
    ["DNS rebinding POST", `/api/r/wallets/${W}/sync`, "POST", { host: `evil.example:${PORT}`, origin: `http://evil.example:${PORT}`, "sec-fetch-site": "same-origin" }],
    ["page on another local port (same-site)", `/api/r/wallets/${W}/sync`, "POST", { origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-site" }],
    ["same-site, no Origin (no-cors GET from localhost:3000)", "/api/r/resolve?q=%40x", "GET", { "sec-fetch-site": "same-site" }],
    ["preflight", `/api/r/wallets/${W}/sync`, "OPTIONS", { origin: foreign, "access-control-request-method": "POST" }],
  ];
  for (const [name, path, method, headers] of cases) {
    test(name, async () => {
      const { handle, c, resolveCalls } = setup();
      const res = await call(handle, req(path, { method, headers, body: method === "POST" ? "{}" : undefined }));
      expect(res.status === 403 || res.status === 405 || res.status === 415).toBe(true);
      expect(c.calls.length).toBe(0);
      expect(resolveCalls.length).toBe(0);
      for (const [k] of res.headers) expect(k.startsWith("access-control-")).toBe(false);
    });
  }

  // Documented behaviour, low risk: a no-cors GET from a browser that sends
  // neither Origin nor Sec-Fetch-Site (Safari before 16.4, Firefox before 90)
  // reaches resolve, which makes upstream requests and writes the alias cache.
  // CORP same-origin and nosniff keep the body from the page.
  test("characterisation: GET with no Origin and no Sec-Fetch-Site reaches resolve", async () => {
    const { handle, resolveCalls } = setup();
    const res = await call(handle, req("/api/r/resolve?q=%40x"));
    expect(res.status).toBe(200);
    expect(resolveCalls).toEqual(["@x"]);
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });
});

describe("QA research server: other checks that held", () => {
  test("a non-numeric Content-Length does not bypass the body cap", async () => {
    const { handle, c } = setup();
    const big = JSON.stringify({ full: true, pad: "x".repeat(10_000) });
    const stream = new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode(big)); ctl.close(); } });
    const r = await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: stream, headers: { "content-length": "abc" } }));
    expect(r.status).toBe(413);
    expect(c.calls.length).toBe(0);
  });

  test("__proto__ and constructor keys in the sync body are refused", async () => {
    const { handle, c } = setup();
    for (const body of ['{"__proto__":{"full":true}}', '{"constructor":{}}']) {
      expect((await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body }))).status).toBe(400);
    }
    expect(c.calls.length).toBe(0);
  });

  test("an error name carrying SSE syntax stays inside one JSON data line", async () => {
    const { handle, c } = setup();
    await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    const res = await call(handle, req(`/api/r/wallets/${W}/status`, { headers: { accept: "text/event-stream" } }));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let text = dec.decode((await reader.read()).value);
    c.last().reject(Object.assign(new Error("m\r\n\r\nevent: done\r\ndata: {}"), { name: "X\n\nevent: done\ndata: {\"forged\":1}" }));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
    const lines = text.split("\n").filter(Boolean);
    expect(lines.filter(l => l.startsWith("event: ")).map(l => l.slice(7))).toEqual(["status", "error", "status"]);
    for (const l of lines) expect(/^(event: (status|error)|data: \{|:)/.test(l)).toBe(true);
    expect(text.includes("\r")).toBe(false);
  });

  test("when a job finishes, every SSE subscriber is released and no heartbeat keeps running", async () => {
    const t = tempDb();
    const c = controllableRun();
    const jobs = createJobs({ run: c.run, now: () => 1 });
    const handle = createHandler({ db: t.db, jobs, port: PORT, heartbeatMs: 5, resolve: async () => ({}), walletStatus: () => ({}) });
    cleanups.push(async () => { await jobs.abortAll(); t.cleanup(); });
    await call(handle, req(`/api/r/wallets/${W}/sync`, { method: "POST", body: "{}" }));
    const readers = [];
    for (let i = 0; i < 5; i++) {
      const res = await call(handle, req(`/api/r/wallets/${W}/status`, { headers: { accept: "text/event-stream" } }));
      readers.push(res.body.getReader());
    }
    expect(jobs.listenerCount(W)).toBe(5);
    c.last().resolve({ runId: 1 });
    await tick();
    expect(jobs.listenerCount(W)).toBe(0);
    for (const r of readers) {
      let done = false;
      for (let i = 0; i < 100 && !done; i++) done = (await r.read()).done;
      expect(done).toBe(true);
    }
  });
});
