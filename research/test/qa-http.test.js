// QA/Security (Phase 2a review): tests that try to break research/sources/http.js.
// A failing test here is a finding; see the QA report for severity and fix.
import { afterAll, describe, expect, test } from "bun:test";
import { createHttp, DeadlineError } from "../sources/http.js";
import { fakeClock } from "./helpers.js";

const servers = [];
afterAll(() => {
  for (const s of servers) s.stop(true);
});
const serve = fetch => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
};

describe("qa: redirects", () => {
  // fetch follows redirects by default. A 3xx from the API host to another host
  // (including 127.0.0.1, where server.js listens) is followed silently, the
  // second host never passes through its own rate-limit bucket, and the caller
  // receives the other host's JSON as if the API had sent it.
  test("qa: a redirect to another host is not followed", async () => {
    let hitsOnB = 0;
    const b = serve(() => {
      hitsOnB++;
      return Response.json({ data: [], pagination: { has_more: false, next_cursor: null }, leaked: true });
    });
    const a = serve(() => new Response(null, { status: 302, headers: { location: `${b}/internal` } }));
    const http = createHttp({ ratePerSec: 1000, maxRetries: 0, deadlineMs: 5000 });
    const outcome = await http.getJson(`${a}/v2/activity`).then(j => j, e => e);
    expect(hitsOnB).toBe(0);
    expect(outcome).toBeInstanceOf(Error);
  });
});

describe("qa: deadline", () => {
  // Headers arrive, then the body stalls. The attempt timeout signal must also
  // cut off res.text(), otherwise the "hard deadline" is not hard.
  test("qa (confirm): a body that stalls after the headers is cut off at the deadline", async () => {
    const url = serve(() => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"data":[')); }, // never closes
    }), { headers: { "content-type": "application/json" } }));
    const http = createHttp({ deadlineMs: 400, attemptTimeoutMs: 60_000, maxRetries: 50, ratePerSec: 1000 });
    const t0 = Date.now();
    const err = await http.getJson(url).catch(e => e);
    expect(err).toBeInstanceOf(DeadlineError);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("qa (confirm): Retry-After: 86400 fails at once instead of sleeping", async () => {
    const clock = fakeClock(0);
    const http = createHttp({ clock, fetch: async () => new Response("{}", { status: 429, headers: { "retry-after": "86400" } }) });
    await expect(http.getJson("https://data-api.polymarket.com/v2/x")).rejects.toBeInstanceOf(DeadlineError);
    expect(clock.slept).toEqual([]);
  });
});

describe("qa: limiter configuration", () => {
  // cli.js passes --rate straight through; a negative or zero-ish rate yields a
  // negative interval and the limiter stops limiting at all.
  test("qa: an invalid ratePerSec is rejected instead of disabling the limiter", async () => {
    const clock = fakeClock(0);
    const times = [];
    let threw = false;
    try {
      const http = createHttp({ clock, ratePerSec: -1, fetch: async () => { times.push(clock.now()); return Response.json({}); } });
      for (let i = 0; i < 4; i++) await http.getJson("https://data-api.polymarket.com/v2/x");
    } catch {
      threw = true;
    }
    // either refused, or still spaced out
    expect(threw || new Set(times).size === times.length).toBe(true);
  });
});

describe("qa: response size", () => {
  // res.text() reads any body fully into memory; there is no size cap.
  test("qa: a response far larger than any real page is refused", async () => {
    const big = "x".repeat(64 * 1024 * 1024);
    const url = serve(() => new Response(`{"data":[],"pad":"${big}"}`, { headers: { "content-type": "application/json" } }));
    const http = createHttp({ ratePerSec: 1000, maxRetries: 0, deadlineMs: 20_000 });
    const outcome = await http.getJson(url).then(() => "accepted", e => e.name);
    expect(outcome).not.toBe("accepted");
  });
});
