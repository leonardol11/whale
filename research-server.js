#!/usr/bin/env bun
// Local research server: bun research-server.js [--port 8778] [--db path]
//
// Binds 127.0.0.1 only and serves JSON and SSE under /api/r/ (no HTML, no static
// files). Configuration comes from argv and constants; nothing is read from the
// environment. Shares no process and no imports with server.js (D-5).
import { createHandler } from "./research/api/routes.js";
import { parseServerArgs } from "./research/api/validate.js";
import { DEFAULT_DB_PATH, openDb } from "./research/db/db.js";
import { createGamma } from "./research/sources/gamma.js";
import { createHttp } from "./research/sources/http.js";
import { resolveWallet } from "./research/sources/resolve.js";
import { createJobs } from "./research/sync/jobs.js";
import { runSync } from "./research/sync/pipeline.js";
import { walletStatus } from "./research/sync/status.js";

export const HOSTNAME = "127.0.0.1";
export const DEFAULT_PORT = 8778;
// Bun counts idleTimeout from the last data received and does not reset it when
// the server writes, so a heartbeat alone does not keep an SSE response open;
// SSE requests are exempted per request with server.timeout(request, 0). The
// global value covers a slow resolve (upstream deadline is 120s per request).
export const IDLE_TIMEOUT_SEC = 255;
const SHUTDOWN_WAIT_MS = 10_000;

const nowSec = () => Math.floor(Date.now() / 1000);

// Wires the real dependencies. Returns the handler and a close function; starts nothing.
export function createApp({ port, dbPath }) {
  const db = openDb(dbPath);
  const http = createHttp(); // one client, so one shared rate limiter for every job and route
  const gamma = createGamma(http);
  const jobs = createJobs({
    now: nowSec,
    run: async ({ wallet, options, onProgress, signal }) => {
      const res = await runSync({
        db, http, query: wallet, expectWallet: wallet, signal, onProgress,
        // One JSON string per line: messages can carry API text.
        log: message => process.stderr.write(`${JSON.stringify(String(message))}\n`),
        fullWalk: options.full === true, allowShrink: options.allowShrink === true,
      });
      return { runId: res.runId, wallet: res.wallet, counters: res.counters };
    },
  });
  const handle = createHandler({
    db, jobs, port, now: nowSec, walletStatus,
    resolve: q => resolveWallet(q, { db, gamma, now: nowSec() }),
  });
  return { db, jobs, handle };
}

async function main() {
  let args;
  try {
    args = parseServerArgs(process.argv.slice(2), { defaultPort: DEFAULT_PORT });
  } catch (error) {
    process.stderr.write(`${error.message}\nusage: bun research-server.js [--port ${DEFAULT_PORT}] [--db path]\n`);
    process.exit(2);
  }
  const app = createApp({ port: args.port, dbPath: args.db ?? DEFAULT_DB_PATH });
  async function onRequest(request, srv) {
    const ip = srv.requestIP(request);
    const response = await app.handle(request, { remoteAddress: ip?.address });
    // Bun's idle timer is not reset by server writes; exempt SSE responses.
    if ((response.headers.get("content-type") ?? "").startsWith("text/event-stream")) srv.timeout(request, 0);
    return response;
  }
  const server = Bun.serve({
    hostname: HOSTNAME,
    port: args.port,
    idleTimeout: IDLE_TIMEOUT_SEC,
    // Bun.serve's request handler (incoming requests; this makes no outgoing call).
    fetch: onRequest,
    error() {
      return new Response('{"error":"internal","message":"Internal error."}', {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
      });
    },
  });
  process.stdout.write(`research server listening on http://${HOSTNAME}:${server.port}/api/r/health\n`);

  let stopping = false;
  const shutdown = async signalName => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`${signalName}: aborting sync jobs and stopping\n`);
    const settled = app.jobs.abortAll(`server received ${signalName}`);
    await Promise.race([settled, new Promise(r => setTimeout(r, SHUTDOWN_WAIT_MS))]);
    server.stop(true);
    try { app.db.close(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) await main();
