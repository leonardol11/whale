// In-process registry of sync jobs for the research server.
//
// - At most one running job per wallet: starting again returns the running job.
// - At most `maxConcurrent` running jobs in total: beyond that start() returns a
//   "busy" result instead of throwing.
// - Each running job keeps its last progress event and a bounded buffer of
//   recent events, replayed to a subscriber that joins late.
// - Listeners are isolated: one that throws is ignored, never breaks the job.
// - abortAll() aborts running jobs through their AbortSignal. Sync commits page
//   by page and is resumable, so aborting at shutdown loses at most one page.
// - Finished jobs are kept only in a small bounded history.
//
// `run({ wallet, options, onProgress, signal })` is injected; the server wires it
// to runSync. Whatever it resolves to is stored as the job's `result`, so it
// should be small and JSON-serialisable.

export const DEFAULT_MAX_CONCURRENT = 2;
export const DEFAULT_HISTORY = 20;
export const DEFAULT_BUFFER = 100;
const MAX_ERROR_MESSAGE = 1000;

const defaultNow = () => Math.floor(Date.now() / 1000);

function positiveInt(name, v) {
  if (!Number.isInteger(v) || v < 1) throw new RangeError(`createJobs: ${name} must be a positive integer.`);
  return v;
}

export function createJobs({ run, now = defaultNow, maxConcurrent = DEFAULT_MAX_CONCURRENT, historySize = DEFAULT_HISTORY, bufferSize = DEFAULT_BUFFER } = {}) {
  if (typeof run !== "function") throw new TypeError("createJobs: run must be a function.");
  positiveInt("maxConcurrent", maxConcurrent);
  positiveInt("historySize", historySize);
  positiveInt("bufferSize", bufferSize);

  let nextId = 1;
  let closed = false;
  const running = new Map(); // wallet -> job
  const history = []; // finished jobs, oldest first
  const listeners = new Map(); // wallet -> Set<listener>

  // A public, JSON-ready view of a job. Never exposes the controller or the buffer.
  function summary(job) {
    if (!job) return null;
    return {
      id: job.id,
      wallet: job.wallet,
      state: job.state,
      options: { ...job.options },
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      progress: job.progress,
      events: job.seq,
      eventsDropped: job.dropped,
      result: job.result,
      error: job.error,
    };
  }

  function emit(job, event) {
    const set = listeners.get(job.wallet);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // A listener's failure is its own; the job and other listeners go on.
      }
    }
  }

  function record(job, type, data) {
    job.seq += 1;
    const event = { seq: job.seq, jobId: job.id, type, data };
    job.buffer.push(event);
    if (job.buffer.length > bufferSize) {
      job.buffer.shift();
      job.dropped += 1;
    }
    emit(job, event);
  }

  function finish(job, state, { result = null, error = null } = {}) {
    if (job.state !== "running") return;
    job.state = state;
    job.finishedAt = now();
    job.result = result;
    job.error = error;
    if (running.get(job.wallet) === job) running.delete(job.wallet);
    history.push(job);
    while (history.length > historySize) history.shift();
    job.buffer = []; // finished jobs keep only their summary
    emit(job, { seq: job.seq + 1, jobId: job.id, type: state === "ok" ? "done" : "error", data: summary(job) });
  }

  // Must not throw: a job whose failure cannot be described still has to finish.
  function describeError(error) {
    try {
      const name = typeof error?.name === "string" && error.name ? error.name : "Error";
      const message = typeof error?.message === "string" ? error.message : String(error ?? "unknown error");
      const out = { name: name.slice(0, 100), message: message.slice(0, MAX_ERROR_MESSAGE) };
      if (Number.isInteger(error?.runId)) out.runId = error.runId;
      return out;
    } catch {
      return { name: "Error", message: "The job failed with a value that could not be described." };
    }
  }

  // -> { ok: true, started: true|false, job } | { ok: false, busy: true, running, maxConcurrent }
  //    | { ok: false, closed: true } after abortAll()
  function start(wallet, options = {}) {
    if (closed) return { ok: false, closed: true };
    const existing = running.get(wallet);
    if (existing) return { ok: true, started: false, job: summary(existing) };
    if (running.size >= maxConcurrent) return { ok: false, busy: true, running: running.size, maxConcurrent };

    const controller = new AbortController();
    const job = {
      id: nextId++, wallet, options: { ...options }, state: "running", startedAt: now(), finishedAt: null,
      progress: null, seq: 0, dropped: 0, buffer: [], result: null, error: null, controller, promise: null,
    };
    running.set(wallet, job);

    const onProgress = p => {
      if (job.state !== "running") return;
      job.progress = p;
      record(job, "progress", p);
    };

    let pending;
    try {
      pending = Promise.resolve(run({ wallet, options: { ...options }, onProgress, signal: controller.signal }));
    } catch (error) {
      pending = Promise.reject(error);
    }
    job.promise = pending.then(
      result => finish(job, "ok", { result: result ?? null }),
      error => finish(job, "error", { error: describeError(error) }),
    );
    return { ok: true, started: true, job: summary(job) };
  }

  // -> the running job for the wallet, else its most recent finished job, else null
  function get(wallet) {
    const r = running.get(wallet);
    if (r) return summary(r);
    for (let i = history.length - 1; i >= 0; i--) if (history[i].wallet === wallet) return summary(history[i]);
    return null;
  }

  function isRunning(wallet) {
    return running.has(wallet);
  }

  // Listener receives { seq, jobId, type: "progress" | "done" | "error", data }.
  // With replay (default), the running job's buffered events are delivered first,
  // synchronously, so no event falls between the replay and the live stream.
  function subscribe(wallet, listener, { replay = true } = {}) {
    if (typeof listener !== "function") throw new TypeError("subscribe: listener must be a function.");
    const own = event => listener(event);
    let set = listeners.get(wallet);
    if (!set) listeners.set(wallet, (set = new Set()));
    set.add(own);
    const job = running.get(wallet);
    if (replay && job) {
      for (const event of [...job.buffer]) {
        if (!set.has(own)) break;
        try {
          listener(event);
        } catch {}
      }
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const s = listeners.get(wallet);
      if (!s) return;
      s.delete(own);
      if (s.size === 0) listeners.delete(wallet);
    };
  }

  // Aborts every running job and refuses new ones from then on (it is the
  // shutdown path); resolves when the running jobs have all settled.
  function abortAll(reason = "server shutting down") {
    closed = true;
    const jobs = [...running.values()];
    for (const job of jobs) {
      try {
        job.controller.abort(new Error(reason));
      } catch {}
    }
    return Promise.allSettled(jobs.map(j => j.promise));
  }

  function list() {
    return { running: [...running.values()].map(summary), finished: history.map(summary) };
  }

  function listenerCount(wallet) {
    return listeners.get(wallet)?.size ?? 0;
  }

  return { start, get, isRunning, subscribe, abortAll, list, listenerCount, maxConcurrent };
}
