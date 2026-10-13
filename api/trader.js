// Vercel function for the trader lookup. Locally, server.js serves the same
// route; on a static deploy this is the only backend the page needs.
import { traderReport } from "../lib/trader-stats.js";

export const config = { maxDuration: 60 };

const json = (body, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache } });

export async function GET(request) {
  const q = new URL(request.url).searchParams.get("q") || "";
  try {
    // Let Vercel's edge cache absorb repeat lookups for a couple of minutes.
    return json(await traderReport(q, { signal: request.signal }), 200, "public, s-maxage=120, stale-while-revalidate=60");
  } catch (error) {
    if (error.candidates) return json({ error: error.message, candidates: error.candidates }, 409);
    return json({ error: error.message || "Lookup failed" }, error.status >= 400 ? error.status : 502);
  }
}
