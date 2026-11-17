// Vercel function for the trader lookup. Locally, server.js serves the same
// route; on a static deploy this is the only backend the page needs.
import { traderReport } from "../lib/trader-stats.js";

export const config = { maxDuration: 60 };

const json = (body, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache } });

export async function GET(request) {
  const q = new URL(request.url).searchParams.get("q") || "";
  try {
    // The read stops at 40s so a huge account returns a partial report instead of
    // hitting the 60s limit; the margin covers requests still in flight. The edge cache absorbs repeat lookups for a minute;
    // there is no stale-while-revalidate, so nothing older than that is served.
    return json(await traderReport(q, { signal: request.signal, budgetMs: 40_000 }), 200, "public, s-maxage=60");
  } catch (error) {
    if (error.candidates) return json({ error: error.message, candidates: error.candidates }, 409);
    return json({ error: error.message || "Lookup failed" }, error.status >= 400 ? error.status : 502);
  }
}
