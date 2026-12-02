import { describe, expect, test } from "bun:test";
import { AbortedError, ApiRetiredError, createHttp, DeadlineError, HttpError, RetriesExhaustedError } from "../sources/http.js";
import { fakeClock } from "./helpers.js";

const ok = body => new Response(JSON.stringify(body), { status: 200 });
const URL_A = "https://data-api.polymarket.com/v2/x";
const URL_B = "https://gamma-api.polymarket.com/y";

function scripted(responses) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = responses.length > 1 ? responses.shift() : responses[0];
    return typeof next === "function" ? next(url, init) : next.clone();
  };
  return { fetch, calls };
}

describe("rate limiter", () => {
  test("default is at most 2 requests per second per host, hosts independent", async () => {
    const clock = fakeClock(0);
    const times = [];
    const http = createHttp({ clock, fetch: async url => { times.push([new URL(url).host, clock.now()]); return ok({}); } });
    for (let i = 0; i < 5; i++) await http.getJson(URL_A);
    await http.getJson(URL_B);
    const a = times.filter(t => t[0] === "data-api.polymarket.com").map(t => t[1]);
    expect(a).toEqual([0, 500, 1000, 1500, 2000]);
    // the other host has its own bucket: no wait
    expect(times.find(t => t[0] === "gamma-api.polymarket.com")[1]).toBe(2000);
  });

  test("concurrent callers share one bucket and concurrency stays bounded", async () => {
    let inFlight = 0;
    let max = 0;
    const http = createHttp({
      concurrency: 3, ratePerSec: 1000,
      fetch: async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise(r => setTimeout(r, 5));
        inFlight--;
        return ok({});
      },
    });
    await Promise.all(Array.from({ length: 12 }, () => http.getJson(URL_A)));
    expect(max).toBeLessThanOrEqual(3);
    expect(http.stats().requests).toBe(12);
  });
});

describe("retries", () => {
  test("429 honours Retry-After, 5xx and network errors back off, then success; counters are exact", async () => {
    const clock = fakeClock(0);
    const s = scripted([
      new Response("{}", { status: 429, headers: { "retry-after": "7" } }),
      new Response("{}", { status: 503 }),
      () => { throw new TypeError("connection reset"); },
      ok({ fine: true }),
    ]);
    const http = createHttp({ clock, fetch: s.fetch, random: () => 0, ratePerSec: 1000 });
    const callCounters = {};
    expect(await http.getJson(URL_A, { counters: callCounters })).toEqual({ fine: true });
    expect(clock.slept).toContain(7000);
    expect(callCounters).toMatchObject({ requests: 4, retries: 3, rateLimited: 1, serverErrors: 1, networkErrors: 1 });
    expect(http.stats().byHost["data-api.polymarket.com"].requests).toBe(4);
  });

  test("HTTP 410 fails immediately with an API-retired error", async () => {
    const s = scripted([new Response("gone", { status: 410 })]);
    const http = createHttp({ clock: fakeClock(), fetch: s.fetch });
    const err = await http.getJson(URL_A).catch(e => e);
    expect(err).toBeInstanceOf(ApiRetiredError);
    expect(err.message).toMatch(/API retired/);
    expect(s.calls.length).toBe(1);
  });

  test("other 4xx are not retried and carry the status and API code", async () => {
    const s = scripted([new Response(JSON.stringify({ error: "invalid cursor", code: "invalid_request" }), { status: 400 })]);
    const http = createHttp({ clock: fakeClock(), fetch: s.fetch });
    const err = await http.getJson(URL_A).catch(e => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_request");
    expect(s.calls.length).toBe(1);
  });

  test("retries are bounded", async () => {
    const s = scripted([new Response("{}", { status: 500 })]);
    const http = createHttp({ clock: fakeClock(), fetch: s.fetch, maxRetries: 3, deadlineMs: 10 ** 9 });
    const err = await http.getJson(URL_A).catch(e => e);
    expect(err).toBeInstanceOf(RetriesExhaustedError);
    expect(err.retryable).toBe(true);
    expect(s.calls.length).toBe(4);
  });
});

describe("deadline", () => {
  test("the deadline bounds the total time across retries and waits (fake clock)", async () => {
    const clock = fakeClock(0);
    const s = scripted([new Response("{}", { status: 503 })]);
    const http = createHttp({ clock, fetch: s.fetch, maxRetries: 1000, deadlineMs: 5000, random: () => 0 });
    const err = await http.getJson(URL_A).catch(e => e);
    expect(err).toBeInstanceOf(DeadlineError);
    expect(err.retryable).toBe(true);
    expect(clock.now()).toBeLessThanOrEqual(5000);
    expect(s.calls.length).toBeLessThan(10);
  });

  test("a Retry-After beyond the deadline fails now instead of sleeping past it", async () => {
    const clock = fakeClock(0);
    const s = scripted([new Response("{}", { status: 429, headers: { "retry-after": "120" } })]);
    const http = createHttp({ clock, fetch: s.fetch, deadlineMs: 10_000 });
    await expect(http.getJson(URL_A)).rejects.toBeInstanceOf(DeadlineError);
    expect(clock.now()).toBe(0);
  });

  test("a hung request is cut off at the deadline (real time)", async () => {
    const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const http = createHttp({ fetch: hang, deadlineMs: 150, attemptTimeoutMs: 60_000, maxRetries: 100 });
    const t0 = Date.now();
    const err = await http.getJson(URL_A).catch(e => e);
    expect(err).toBeInstanceOf(DeadlineError);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  test("slow attempts are retried within the deadline, the whole call still ends by it (real time)", async () => {
    let n = 0;
    const slowThenOk = (url, init) => (++n < 3
      ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)))
      : Promise.resolve(ok({ n })));
    const http = createHttp({ fetch: slowThenOk, deadlineMs: 2000, attemptTimeoutMs: 60, backoffBaseMs: 10, ratePerSec: 1000 });
    expect(await http.getJson(URL_A)).toEqual({ n: 3 });
  });

  test("a caller abort stops immediately and is not retried", async () => {
    const ctl = new AbortController();
    const s = scripted([() => { ctl.abort(new Error("stop")); throw new TypeError("aborted"); }]);
    const http = createHttp({ clock: fakeClock(), fetch: s.fetch });
    await expect(http.getJson(URL_A, { signal: ctl.signal })).rejects.toBeInstanceOf(AbortedError);
    expect(s.calls.length).toBe(1);
  });
});
