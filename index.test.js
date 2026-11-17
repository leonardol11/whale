// Runs index.html's inline script against a stub DOM and a fake Polymarket, to
// pin down what hosted (Vercel) mode sends over the network and when it renders.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const script = html.slice(html.lastIndexOf("<script>") + 8, html.lastIndexOf("</script>"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hex = (n, width) => n.toString(16).padStart(width, "0");

// Timestamps sit in the last couple of hours unless a test spreads them out.
const NOW = Math.floor(Date.now() / 1000);
const trade = (i, over = {}) => ({
  proxy_wallet: "0x" + hex(i, 40), side: "BUY", token_id: String(i), condition_id: "0x" + hex(i, 64),
  size: 100000, price: 0.4, timestamp: NOW - 5000 + i, title: "Market " + i, slug: "m" + i, event_slug: "e" + i,
  outcome: "Yes", outcome_index: 0, name: "", pseudonym: "P" + i, transaction_hash: "0x" + hex(i, 64), ...over,
});

function boot({ feed, filters = null, tradesStatus = null, backend = false } = {}) {
  const env = { feed, tradesStatus, reqs: [], feedWrites: 0, intervals: [], handlers: {} };
  const els = new Map();
  const el = id => {
    if (!els.has(id)) {
      const node = { textContent: "", hidden: false, value: "", dataset: {}, title: "", className: "", style: {}, classList: { toggle() {} },
        addEventListener(type, fn) { env.handlers[id + ":" + type] = fn; }, checkValidity: () => true };
      let inner = "";
      Object.defineProperty(node, "innerHTML", { get: () => inner, set(v) { inner = v; if (id === "feed") env.feedWrites++; } });
      els.set(id, node);
    }
    return els.get(id);
  };
  env.el = el;
  const document = { getElementById: el, querySelectorAll: () => [], addEventListener() {}, hidden: false, documentElement: { dataset: {} } };
  const storage = { getItem: key => (key === "ww_filters" && filters ? JSON.stringify(filters) : null), setItem() {} };
  // No backend: the event stream fails on first contact, as it does on Vercel.
  // With one, the test drives the stream through env.es.
  class EventSource {
    constructor() { this.on = {}; env.es = this; if (!backend) setTimeout(() => this.onerror?.(), 5); }
    addEventListener(type, fn) { this.on[type] = fn; }
    emit(type, value) { this.on[type]({ data: JSON.stringify(value) }); }
    close() {}
  }
  const json = (body, init) => new Response(JSON.stringify(body), init);
  const fetch = async url => {
    const u = new URL(String(url));
    env.reqs.push(u);
    const q = u.searchParams;
    if (u.pathname === "/v2/trades") {
      if (env.tradesStatus) return json({ error: "x" }, { status: env.tradesStatus, headers: { "retry-after": "30" } });
      const from = Number(q.get("cursor") || 0), to = from + Number(q.get("limit") || 50);
      return json({ data: env.feed.slice(from, to), pagination: { has_more: to < env.feed.length, next_cursor: to < env.feed.length ? String(to) : null } });
    }
    if (u.pathname === "/v2/activity" || u.pathname === "/v2/positions") return json({ data: [], pagination: { has_more: false } });
    if (u.host === "gamma-api.polymarket.com") return json(q.get("closed") === "false" ? q.getAll("condition_ids").map(conditionId => ({ conditionId })) : []);
    return json({}, { status: 404 });
  };
  const setInterval = (fn, ms) => { env.intervals.push({ fn, ms }); return env.intervals.length; };
  new Function("document", "localStorage", "sessionStorage", "location", "EventSource", "fetch", "setInterval", "clearInterval", script)(
    document, storage, storage, { protocol: "https:", hostname: backend ? "localhost" : "whales.example.app" }, EventSource, fetch, setInterval, () => {});
  env.poll = async () => { await env.intervals.find(t => t.ms === 2000).fn(); await sleep(120); };
  env.trades = () => env.reqs.filter(u => u.pathname === "/v2/trades");
  env.click = (id, dataset = {}) => env.handlers[id + ":click"]({ target: { closest: () => ({ dataset }) } });
  return env;
}

describe("hosted mode", () => {
  test("loads from v2 with a cache-buster, then reads only the tail", async () => {
    const env = boot({ feed: Array.from({ length: 600 }, (_, i) => trade(600 - i)) });
    await sleep(150);
    const fill = env.trades();
    // One small page for a fast first paint, one history page for the rest.
    expect(fill.map(u => u.searchParams.get("limit")).sort()).toEqual(["1000", "50"]);
    expect(env.reqs.every(u => u.host !== "data-api.polymarket.com" || u.pathname.startsWith("/v2/"))).toBe(true);
    for (const u of fill) {
      expect(u.searchParams.get("filter_type")).toBe("CASH");
      expect(u.searchParams.get("filter_amount")).toBe("10000");
      expect(u.searchParams.get("_t")).toBeTruthy();
    }
    expect(env.el("liveTxt").textContent).toBe("POLLING");
    expect(env.el("statCount").textContent).toBe("600");

    await env.poll();
    const tail = env.trades().slice(fill.length);
    expect(tail.map(u => u.searchParams.get("limit"))).toEqual(["50"]);
    expect(tail[0].searchParams.get("_t")).not.toBe(fill[0].searchParams.get("_t"));
  });

  test("a poll with nothing new does not rebuild the feed", async () => {
    const env = boot({ feed: Array.from({ length: 60 }, (_, i) => trade(60 - i)) });
    await sleep(700);                       // let history and status renders settle
    const writes = env.feedWrites, requests = env.reqs.length;
    await env.poll();
    expect(env.reqs.length).toBe(requests + 1);
    expect(env.feedWrites).toBe(writes);
  });

  test("a burst larger than one tail page is paged back until it meets the buffer", async () => {
    const env = boot({ feed: Array.from({ length: 60 }, (_, i) => trade(60 - i)) });
    await sleep(150);
    const before = env.trades().length;
    env.feed.unshift(...Array.from({ length: 120 }, (_, i) => trade(1000 - i)));
    await env.poll();
    const burst = env.trades().slice(before);
    expect(burst.map(u => u.searchParams.get("cursor"))).toEqual([null, "50", "100"]);
    expect(env.el("statCount").textContent).toBe("180");
    expect(env.el("feed").innerHTML).toContain("Market 1000");
  });

  test("a 429 pauses polling for the advised delay instead of hammering", async () => {
    const env = boot({ feed: Array.from({ length: 10 }, (_, i) => trade(10 - i)) });
    await sleep(150);
    env.tradesStatus = 429;
    await env.poll();
    const after = env.trades().length;
    await env.poll();
    await env.poll();
    expect(env.trades().length).toBe(after);
    expect(env.el("updated").textContent).toContain("rate limited");
  });

  test("a retired route is reported as such", async () => {
    const env = boot({ feed: [], tradesStatus: 410 });
    await sleep(150);
    expect(env.el("updated").textContent).toContain("retired");
    expect(env.el("historyText").textContent).toContain("History stopped");
    expect(env.el("historyRetry").hidden).toBe(false);
  });

  test("combo trades are labelled and never looked up on Gamma", async () => {
    const combo = trade(99, { slug: "", event_slug: "", outcome: "", outcome_index: 999, title: "A AND B" });
    const env = boot({ feed: [combo, trade(5)] });
    await sleep(300);
    const asked = env.reqs.filter(u => u.host === "gamma-api.polymarket.com").flatMap(u => u.searchParams.getAll("condition_ids"));
    expect(asked).toContain(trade(5).condition_id);
    expect(asked).not.toContain(combo.condition_id);
    expect(env.el("feed").innerHTML).toContain("Combo");
    await env.poll();
    await env.poll();
    expect(env.reqs.filter(u => u.host === "gamma-api.polymarket.com")).toHaveLength(2);   // one active + one closed lookup, ever
  });

  test("wallet history is only read for rows the other filters let through", async () => {
    const feed = [trade(4), trade(3, { side: "SELL" }), trade(2), trade(1, { side: "SELL" })];
    const env = boot({ feed, filters: { side: "BUY" } });
    await sleep(300);
    const wallets = env.reqs.filter(u => u.pathname === "/v2/activity").map(u => u.searchParams.get("user")).sort();
    expect(wallets).toEqual([trade(2).proxy_wallet, trade(4).proxy_wallet]);
    expect(env.reqs.filter(u => u.pathname === "/v2/positions")).toHaveLength(2);
  });
});

describe("history", () => {
  // One trade every 25 minutes, newest first: 2,500 trades span about 43 days.
  const spread = () => Array.from({ length: 2500 }, (_, i) => trade(3000 - i, { timestamp: NOW - i * 1500 }));
  const historyPages = env => env.trades().filter(u => u.searchParams.get("limit") === "1000" || Number(u.searchParams.get("cursor")) >= 1000);

  test("pages back to the start of the period and no further", async () => {
    const env = boot({ feed: spread() });
    await sleep(400);
    // 30 days is 1,728 trades: the second 1000-row page crosses it, the third is never asked for.
    expect(historyPages(env).map(u => u.searchParams.get("cursor"))).toEqual([null, "1000"]);
    expect(env.el("statCount").textContent).toBe("1,728");
    expect(env.el("historyText").textContent).toContain("Full 30 days loaded");
    expect(env.el("feedTitle").textContent).toBe("Trades · last 30 days");
  });

  test("groups rows under day headers with that day's totals, and shows more on request", async () => {
    const env = boot({ feed: spread() });
    await sleep(400);
    const html = env.el("feed").innerHTML;
    const headers = html.match(/<div class="day">.*?<\/div>/g).map(h => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    expect(headers[0]).toStartWith("Today");
    expect(headers.length).toBeGreaterThan(1);
    // Every header carries the whole day's count, not only the rows drawn under it.
    const counted = headers.reduce((sum, h) => sum + Number(h.match(/(\d+) trades?/)[1]), 0);
    expect((html.match(/data-trade-id=/g) || []).length).toBe(150);
    expect(counted).toBeGreaterThanOrEqual(150);
    expect(env.el("feedCount").textContent).toContain("150 shown of 1,728 matching");
    expect(env.el("moreBtn").hidden).toBe(false);
    expect(env.el("moreBtn").textContent).toContain("Show 150 more");

    env.handlers["moreBtn:click"]();
    expect((env.el("feed").innerHTML.match(/data-trade-id=/g) || []).length).toBe(300);
  });

  test("a shorter period reads less, and widening it resumes where it stopped", async () => {
    const env = boot({ feed: spread(), filters: { period: "24h" } });
    await sleep(400);
    expect(historyPages(env).map(u => u.searchParams.get("cursor"))).toEqual([null]);
    expect(env.el("statCount").textContent).toBe("58");
    expect(env.el("feedTitle").textContent).toBe("Trades · last 24 hours");

    env.click("periodSeg", { period: "30d" });
    await sleep(400);
    expect(historyPages(env).map(u => u.searchParams.get("cursor"))).toEqual([null, "1000"]);
    expect(env.el("statCount").textContent).toBe("1,728");
  });

  test("with a backend, history survives the live snapshot and a live copy replaces its history twin", async () => {
    const feed = Array.from({ length: 20 }, (_, i) => trade(20 - i));
    const env = boot({ feed, backend: true });
    await sleep(200);
    expect(env.el("statCount").textContent).toBe("20");
    const twin = trade(5);
    env.es.onopen();
    env.es.emit("snapshot", { health: null, trades: [
      { id: "live-1", source: "settlement", settlement: "confirmed", transactionHash: twin.transaction_hash, asset: twin.token_id, side: "BUY",
        conditionId: twin.condition_id, size: 100000, price: 0.4, timestamp: twin.timestamp, title: "Live copy", detectedAt: Date.now() },
      { id: "live-2", source: "stream", settlement: "pending", asset: "777", side: "SELL", conditionId: "0x" + hex(777, 64),
        size: 100000, price: 0.4, timestamp: NOW, title: "Live only", detectedAt: Date.now() },
    ] });
    await sleep(200);
    expect(env.el("statCount").textContent).toBe("21");            // 20 history - 1 twin + 2 live
    const html = env.el("feed").innerHTML;
    expect(html).toContain("Live copy");
    expect(html).toContain("Live only");
    expect(html).not.toContain(">Market 5<");
    expect(env.trades().every(u => u.searchParams.get("limit") === "1000")).toBe(true);   // no polling beside a backend
  });
});

