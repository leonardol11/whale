import { describe, expect, test } from "bun:test";
import { createJobs } from "../sync/jobs.js";

const W1 = "0x" + "11".repeat(20);
const W2 = "0x" + "22".repeat(20);
const W3 = "0x" + "33".repeat(20);

// A run function whose jobs are finished by the test.
function controllableRun() {
  const calls = [];
  const run = ({ wallet, options, onProgress, signal }) => new Promise((resolve, reject) => {
    const call = { wallet, options, onProgress, signal, resolve, reject };
    signal.addEventListener("abort", () => reject(Object.assign(new Error(`aborted: ${signal.reason?.message}`), { name: "AbortedError" })));
    calls.push(call);
  });
  return { run, calls, last: () => calls.at(-1) };
}

const tick = () => new Promise(r => setTimeout(r, 0));

describe("jobs", () => {
  test("one running job per wallet: a second start returns the running job", () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run, now: () => 100 });
    const a = jobs.start(W1, { full: false });
    const b = jobs.start(W1, { full: true });
    expect(a.ok && a.started).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.started).toBe(false);
    expect(b.job.id).toBe(a.job.id);
    expect(c.calls.length).toBe(1);
    expect(a.job).toMatchObject({ wallet: W1, state: "running", startedAt: 100, finishedAt: null, progress: null, error: null });
  });

  test("concurrency cap returns busy instead of throwing, and frees up when a job ends", async () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run, maxConcurrent: 2 });
    jobs.start(W1);
    jobs.start(W2);
    const busy = jobs.start(W3);
    expect(busy).toEqual({ ok: false, busy: true, running: 2, maxConcurrent: 2 });
    expect(c.calls.length).toBe(2);
    c.calls[0].resolve({ runId: 1 });
    await tick();
    expect(jobs.start(W3).started).toBe(true);
  });

  test("progress fans out to every listener; a late joiner gets the buffer replayed in order", () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run, bufferSize: 3 });
    jobs.start(W1);
    const early = [];
    jobs.subscribe(W1, e => early.push(e));
    for (let i = 1; i <= 5; i++) c.last().onProgress({ phase: "activity", page: i });
    const late = [];
    jobs.subscribe(W1, e => late.push(e));
    expect(early.map(e => e.data.page)).toEqual([1, 2, 3, 4, 5]);
    expect(late.map(e => e.data.page)).toEqual([3, 4, 5]);
    expect(late.every(e => e.type === "progress")).toBe(true);
    const s = jobs.get(W1);
    expect(s.progress).toEqual({ phase: "activity", page: 5 });
    expect(s.events).toBe(5);
    expect(s.eventsDropped).toBe(2);
    c.last().onProgress({ phase: "markets", done: 1, total: 2 });
    expect(late.at(-1).data).toEqual({ phase: "markets", done: 1, total: 2 });
  });

  test("progress is forwarded as received, unknown phases and fields included", () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run });
    jobs.start(W1);
    const got = [];
    jobs.subscribe(W1, e => got.push(e.data));
    const p = { phase: "snapshots", something: [1, 2], nested: { a: null } };
    c.last().onProgress(p);
    expect(got).toEqual([p]);
  });

  test("success: state ok, result kept, done event emitted", async () => {
    const c = controllableRun();
    let t = 10;
    const jobs = createJobs({ run: c.run, now: () => t });
    jobs.start(W1);
    const got = [];
    jobs.subscribe(W1, e => got.push(e));
    t = 20;
    c.last().resolve({ runId: 7, wallet: W1 });
    await tick();
    const s = jobs.get(W1);
    expect(s).toMatchObject({ state: "ok", startedAt: 10, finishedAt: 20, result: { runId: 7, wallet: W1 }, error: null });
    expect(got.at(-1).type).toBe("done");
    expect(got.at(-1).data.state).toBe("ok");
    expect(jobs.isRunning(W1)).toBe(false);
  });

  test("failure: error name and message captured; run throwing synchronously is captured too", async () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run });
    jobs.start(W1);
    const got = [];
    jobs.subscribe(W1, e => got.push(e));
    const err = Object.assign(new Error("shrink refused\nsecond line"), { name: "ShrinkError", runId: 12 });
    c.last().reject(err);
    await tick();
    expect(jobs.get(W1)).toMatchObject({ state: "error", error: { name: "ShrinkError", message: "shrink refused\nsecond line", runId: 12 } });
    expect(got.at(-1).type).toBe("error");

    const sync = createJobs({ run: () => { throw new TypeError("boom"); } });
    const r = sync.start(W2);
    expect(r.started).toBe(true);
    await tick();
    expect(sync.get(W2)).toMatchObject({ state: "error", error: { name: "TypeError", message: "boom" } });
  });

  test("a throwing listener breaks neither the job nor other listeners", async () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run });
    jobs.start(W1);
    jobs.subscribe(W1, () => { throw new Error("bad listener"); });
    const got = [];
    jobs.subscribe(W1, e => got.push(e.type));
    expect(() => c.last().onProgress({ phase: "activity" })).not.toThrow();
    c.last().resolve({});
    await tick();
    expect(got).toEqual(["progress", "done"]);
    expect(jobs.get(W1).state).toBe("ok");
  });

  test("unsubscribe stops delivery and is idempotent", () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run });
    jobs.start(W1);
    const got = [];
    const off = jobs.subscribe(W1, e => got.push(e));
    expect(jobs.listenerCount(W1)).toBe(1);
    off();
    off();
    expect(jobs.listenerCount(W1)).toBe(0);
    c.last().onProgress({ phase: "activity" });
    expect(got).toEqual([]);
  });

  test("abortAll aborts running jobs through their signal and resolves when they settle", async () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run });
    jobs.start(W1);
    jobs.start(W2);
    await jobs.abortAll("shutdown");
    expect(c.calls.every(x => x.signal.aborted)).toBe(true);
    expect(jobs.get(W1)).toMatchObject({ state: "error", error: { name: "AbortedError" } });
    expect(jobs.get(W2).state).toBe("error");
    expect(jobs.list().running).toEqual([]);
  });

  test("history of finished jobs is bounded; progress after finish is ignored", async () => {
    const c = controllableRun();
    const jobs = createJobs({ run: c.run, historySize: 2 });
    const wallets = [W1, W2, W3];
    for (const w of wallets) {
      jobs.start(w);
      c.last().resolve({});
      await tick();
    }
    expect(jobs.list().finished.map(j => j.wallet)).toEqual([W2, W3]);
    expect(jobs.get(W1)).toBeNull();
    c.last().onProgress({ phase: "late" });
    expect(jobs.get(W3).progress).toBeNull();
  });

  test("rejects bad configuration", () => {
    expect(() => createJobs({})).toThrow();
    expect(() => createJobs({ run: () => {}, maxConcurrent: 0 })).toThrow();
    expect(() => createJobs({ run: () => {}, historySize: 1.5 })).toThrow();
  });
});
