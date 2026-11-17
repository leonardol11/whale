import { afterEach, expect, test } from "bun:test";
import { scoreWallet } from "./whale-score.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("scoreWallet reads the v2 routes and maps their snake_case rows", async () => {
  const urls = [];
  globalThis.fetch = async url => {
    const u = new URL(url);
    urls.push(u);
    const data = u.pathname === "/v2/activity"
      ? [
          { condition_id: "0xa", type: "TRADE", side: "BUY", usdc_size: 10 },
          { condition_id: "0xa", type: "REDEEM", side: "", usdc_size: 25 },
          { condition_id: "0xb", type: "TRADE", side: "BUY", usdc_size: 40 },
          { condition_id: "0xc", type: "TRADE", side: "BUY", usdc_size: 5 },
        ]
      : [{ condition_id: "0xc", current_price: 0.6 }, { condition_id: "0xb", current_price: 0 }];
    return new Response(JSON.stringify({ data, pagination: { has_more: false } }));
  };
  const score = await scoreWallet("0x" + "1".repeat(40));
  expect(urls.map(u => u.pathname).sort()).toEqual(["/v2/activity", "/v2/positions"]);
  expect(urls.find(u => u.pathname === "/v2/activity").searchParams.get("type")).toBe("TRADE,REDEEM");
  // 0xa won (25 back on 10), 0xb lost (worthless), 0xc is still open.
  expect(score).toMatchObject({ wins: 1, decided: 2, staked: 50, net: -25 });
});

test("scoreWallet rejects a retired or unexpected response", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "Data API v1 has been retired" }), { status: 410 });
  await expect(scoreWallet("0x" + "1".repeat(40))).rejects.toThrow("410");
  globalThis.fetch = async () => new Response(JSON.stringify([]));
  await expect(scoreWallet("0x" + "1".repeat(40))).rejects.toThrow("unexpected shape");
});
