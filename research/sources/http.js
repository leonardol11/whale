// The only module under research/ that performs network requests. Everything
// else receives an http client from createHttp().
//
// - one token bucket per host (default 2 requests/s, burst 1)
// - bounded concurrency across all hosts
// - retry on 429, 5xx and network errors with exponential backoff, honouring Retry-After
// - a hard deadline per logical request that also bounds the time spent across retries
// - HTTP 410 fails immediately ("API retired")
// - redirects are refused, and a response over maxResponseBytes is refused
// - counters the caller can read, globally and per call

export class HttpError extends Error {
  constructor(message, { status = null, url = null, body = null, code = null, retryable = false } = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
    this.body = body;
    this.code = code;
    this.retryable = retryable;
  }
}

export class ApiRetiredError extends HttpError {
  constructor(url) {
    super(`API retired: ${describe(url)} returned HTTP 410. Polymarket has removed this endpoint; the client needs updating.`, { status: 410, url });
    this.name = "ApiRetiredError";
  }
}

// Raised when a request (including its retries and waits) would exceed its deadline,
// or when retries are exhausted. Both are resumable: rerunning the sync continues.
export class DeadlineError extends HttpError {
  constructor(message, { url, cause } = {}) {
    super(message, { url, retryable: true });
    this.name = "DeadlineError";
    if (cause) this.cause = cause;
  }
}

export class RetriesExhaustedError extends HttpError {
  constructor(message, { url, status, cause } = {}) {
    super(message, { url, status, retryable: true });
    this.name = "RetriesExhaustedError";
    if (cause) this.cause = cause;
  }
}

export class AbortedError extends Error {
  constructor(reason) {
    super(`Request aborted${reason?.message ? `: ${reason.message}` : ""}`);
    this.name = "AbortedError";
    this.cause = reason;
  }
}

export const DEFAULTS = Object.freeze({
  ratePerSec: 2,
  burst: 1,
  concurrency: 4,
  maxRetries: 6,
  deadlineMs: 120_000,
  attemptTimeoutMs: 30_000,
  backoffBaseMs: 500,
  backoffMaxMs: 30_000,
  // A 1000-row activity page is about 1 MB. Anything far beyond that is not a page.
  maxResponseBytes: 16 * 1024 * 1024,
});

function validateConfig(cfg, hostRates) {
  const need = (name, value, ok) => {
    if (typeof value !== "number" || !Number.isFinite(value) || !ok(value)) {
      throw new RangeError(`createHttp: ${name} is not valid (got ${String(value).slice(0, 40)}).`);
    }
  };
  need("ratePerSec", cfg.ratePerSec, v => v > 0);
  need("burst", cfg.burst, v => v >= 1);
  need("concurrency", cfg.concurrency, v => Number.isInteger(v) && v >= 1);
  need("maxRetries", cfg.maxRetries, v => Number.isInteger(v) && v >= 0);
  need("deadlineMs", cfg.deadlineMs, v => v > 0);
  need("attemptTimeoutMs", cfg.attemptTimeoutMs, v => v > 0);
  need("backoffBaseMs", cfg.backoffBaseMs, v => v >= 0);
  need("backoffMaxMs", cfg.backoffMaxMs, v => v >= 0);
  need("maxResponseBytes", cfg.maxResponseBytes, v => v > 0);
  for (const [host, r] of Object.entries(hostRates)) {
    if (r?.ratePerSec !== undefined) need(`hostRates[${host}].ratePerSec`, r.ratePerSec, v => v > 0);
    if (r?.burst !== undefined) need(`hostRates[${host}].burst`, r.burst, v => v >= 1);
  }
}

// Reads a body as text, refusing one larger than maxBytes without buffering it all.
async function readBody(res, maxBytes, tooLarge) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch {}
    throw tooLarge();
  }
  if (typeof res.body?.getReader !== "function") {
    const text = await res.text();
    if (text.length > maxBytes) throw tooLarge();
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export const realClock = Object.freeze({
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms))),
});

const newCounters = () => ({ requests: 0, retries: 0, rateLimited: 0, serverErrors: 0, networkErrors: 0, deadlineExceeded: 0 });

function describe(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return String(url);
  }
}

// API error text is untrusted: keep it short and printable before it goes into a message.
function safeSnippet(text, max = 200) {
  return String(text ?? "").replace(/[^\x20-\x7e]/g, " ").slice(0, max);
}

function parseRetryAfter(value, nowMs) {
  if (value == null || value === "") return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

export function createHttp(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const clock = options.clock ?? realClock;
  const random = options.random ?? Math.random;
  const hostRates = options.hostRates ?? {};
  // A zero or negative rate would give a negative interval and switch the limiter off.
  validateConfig(cfg, hostRates);
  const counters = newCounters();
  const byHost = new Map();
  const buckets = new Map();

  // --- per-host token bucket (GCRA form: reserve a slot synchronously, then wait for it)
  function bucketFor(host) {
    let b = buckets.get(host);
    if (!b) {
      const rate = hostRates[host]?.ratePerSec ?? cfg.ratePerSec;
      const burst = hostRates[host]?.burst ?? cfg.burst;
      b = { interval: 1000 / rate, tau: (burst - 1) * (1000 / rate), tat: -Infinity };
      buckets.set(host, b);
    }
    return b;
  }

  async function takeToken(host, deadlineAt, url) {
    const b = bucketFor(host);
    const t = clock.now();
    const slot = Math.max(t, b.tat - b.tau);
    if (slot >= deadlineAt) {
      throw new DeadlineError(`Deadline reached waiting for the ${host} rate limiter (${describe(url)}).`, { url });
    }
    b.tat = Math.max(slot, b.tat) + b.interval;
    if (slot > t) await clock.sleep(slot - t);
  }

  // --- global concurrency limit
  let active = 0;
  const waiters = [];
  function acquireSlot(deadlineAt, url) {
    if (active < cfg.concurrency) {
      active++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      const remaining = deadlineAt - clock.now();
      waiter.timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        reject(new DeadlineError(`Deadline reached waiting for a request slot (${describe(url)}).`, { url }));
      }, Math.max(0, Math.min(remaining, 2 ** 31 - 1)));
      waiters.push(waiter);
    });
  }
  function releaseSlot() {
    const next = waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      active--;
    }
  }

  function bump(callCounters, host, key, n = 1) {
    counters[key] += n;
    if (callCounters) callCounters[key] = (callCounters[key] ?? 0) + n;
    let h = byHost.get(host);
    if (!h) byHost.set(host, (h = newCounters()));
    h[key] += n;
  }

  // One logical GET returning parsed JSON. Options: deadlineMs, signal, counters,
  // allowStatus (array of non-2xx statuses returned as {status, json} instead of thrown).
  async function request(url, { deadlineMs = cfg.deadlineMs, signal, counters: callCounters, allowStatus = [] } = {}) {
    const href = String(url);
    const host = new URL(href).host;
    const deadlineAt = clock.now() + deadlineMs;
    const remaining = () => deadlineAt - clock.now();
    const checkAbort = () => {
      if (signal?.aborted) throw new AbortedError(signal.reason);
    };
    const deadlineFail = (why, cause) => {
      bump(callCounters, host, "deadlineExceeded");
      return new DeadlineError(`Deadline of ${deadlineMs}ms exceeded for ${describe(href)}: ${why}. Nothing from this request was stored; rerun to resume.`, { url: href, cause });
    };

    let lastFailure = null;
    for (let attempt = 0; ; attempt++) {
      checkAbort();
      if (attempt > cfg.maxRetries) {
        throw new RetriesExhaustedError(
          `Gave up on ${describe(href)} after ${cfg.maxRetries + 1} attempts (last: ${lastFailure?.message ?? "unknown"}). Nothing from this request was stored; rerun to resume.`,
          { url: href, status: lastFailure?.status ?? null, cause: lastFailure },
        );
      }
      if (remaining() <= 0) throw deadlineFail("no time left before attempt", lastFailure);
      if (attempt > 0) bump(callCounters, host, "retries");

      let res;
      let text;
      await acquireSlot(deadlineAt, href);
      try {
        try {
          await takeToken(host, deadlineAt, href);
        } catch (error) {
          if (error instanceof DeadlineError) bump(callCounters, host, "deadlineExceeded");
          throw error;
        }
        checkAbort();
        const attemptMs = Math.max(1, Math.min(cfg.attemptTimeoutMs, remaining()));
        const timeout = AbortSignal.timeout(attemptMs);
        const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        bump(callCounters, host, "requests");
        try {
          // Redirects are never followed: the target host would skip its own rate
          // limit and its answer would be taken as the API's.
          res = await fetchImpl(href, { method: "GET", headers: { Accept: "application/json" }, signal: attemptSignal, redirect: "manual" });
          if (res.status >= 300 && res.status < 400) {
            try { await res.body?.cancel?.(); } catch {}
            throw new HttpError(`${describe(href)} answered with a redirect (HTTP ${res.status}). Redirects are not followed.`, { status: res.status, url: href });
          }
          text = await readBody(res, cfg.maxResponseBytes, () => new HttpError(
            `${describe(href)} sent a response larger than ${cfg.maxResponseBytes} bytes. Refused; nothing from this request was stored.`,
            { status: res.status, url: href, code: "response_too_large" },
          ));
        } catch (error) {
          if (signal?.aborted) throw new AbortedError(signal.reason);
          if (error instanceof HttpError) throw error;
          bump(callCounters, host, "networkErrors");
          lastFailure = { message: `network error: ${safeSnippet(error?.message ?? error)}`, status: null };
          res = null;
        }
      } finally {
        releaseSlot();
      }

      let waitMs;
      if (res) {
        const status = res.status;
        if (status >= 200 && status < 300 || allowStatus.includes(status)) {
          let json = null;
          if (text.length) {
            try {
              json = JSON.parse(text);
            } catch {
              if (status >= 200 && status < 300) {
                throw new HttpError(`${describe(href)} returned HTTP ${status} with a body that is not JSON.`, { status, url: href, body: safeSnippet(text) });
              }
            }
          }
          return { status, json };
        }
        if (status === 410) throw new ApiRetiredError(href);
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {}
        const apiMessage = safeSnippet(body?.error ?? text);
        if (status === 429 || status >= 500) {
          bump(callCounters, host, status === 429 ? "rateLimited" : "serverErrors");
          lastFailure = { message: `HTTP ${status} ${apiMessage}`.trim(), status };
          const retryAfter = parseRetryAfter(res.headers?.get?.("retry-after"), Date.now());
          if (retryAfter != null) {
            if (retryAfter >= remaining()) throw deadlineFail(`HTTP ${status} with Retry-After ${retryAfter}ms beyond the deadline`, lastFailure);
            waitMs = retryAfter;
          }
        } else {
          throw new HttpError(`${describe(href)} returned HTTP ${status}: ${apiMessage}`, {
            status, url: href, body: safeSnippet(text, 500), code: typeof body?.code === "string" ? body.code : null,
          });
        }
      }
      if (attempt >= cfg.maxRetries) continue; // loop top throws RetriesExhaustedError
      if (waitMs == null) {
        const base = Math.min(cfg.backoffMaxMs, cfg.backoffBaseMs * 2 ** attempt);
        waitMs = base + random() * base * 0.25;
      }
      if (waitMs >= remaining()) throw deadlineFail(`next retry would start after the deadline`, lastFailure);
      await clock.sleep(waitMs);
    }
  }

  async function getJson(url, opts) {
    return (await request(url, opts)).json;
  }

  return {
    request,
    getJson,
    stats: () => ({ ...counters, byHost: Object.fromEntries([...byHost].map(([h, c]) => [h, { ...c }])) }),
    config: Object.freeze({ ...cfg, hostRates }),
  };
}
