// Pure request checks for the research server. Nothing here touches the network
// or the database.

export const WALLET_RE = /^0x[0-9a-f]{40}$/;
export const MAX_BODY_BYTES = 4096;
export const MAX_QUERY_CHARS = 500;

export const isWallet = w => typeof w === "string" && WALLET_RE.test(w);

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const LOOPBACK_V4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);
const MAPPED_V4 = new RegExp(`^::ffff:(127\\.${OCTET}\\.${OCTET}\\.${OCTET})$`, "i");
const LOOPBACK_V6 = new Set(["::1", "0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001"]);

// 127.0.0.0/8, ::1, and IPv4-mapped 127.x. Anything missing or unparsable is not loopback.
export function isLoopback(address) {
  if (typeof address !== "string" || address.length > 64) return false;
  const a = address.trim().toLowerCase();
  return LOOPBACK_V4.test(a) || MAPPED_V4.test(a) || LOOPBACK_V6.has(a);
}

export const allowedHosts = port => [`127.0.0.1:${port}`, `localhost:${port}`];
export const allowedOrigins = port => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

// Host must name this server exactly (DNS rebinding defence).
export function hostAllowed(host, port) {
  return typeof host === "string" && allowedHosts(port).includes(host.toLowerCase());
}

// Absent Origin is allowed (curl, same-origin GET); a present one must match exactly.
export function originAllowed(origin, port) {
  return origin === null || origin === undefined || allowedOrigins(port).includes(origin);
}

// Absent is allowed (non-browser clients); present must be same-origin or none.
export function fetchSiteAllowed(site) {
  return site === null || site === undefined || site === "same-origin" || site === "none";
}

export function isJsonContentType(value) {
  if (typeof value !== "string") return false;
  return value.split(";")[0].trim().toLowerCase() === "application/json";
}

// Sync request body: a JSON object with optional boolean `full` and `allowShrink`.
// -> { ok: true, options } | { ok: false, message }
export function parseSyncBody(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, message: "The body must be a JSON object." };
  }
  const allowed = ["full", "allowShrink"];
  const unknown = Object.keys(body).filter(k => !allowed.includes(k));
  if (unknown.length) return { ok: false, message: `Unknown field(s): ${unknown.slice(0, 5).join(", ").slice(0, 200)}.` };
  for (const k of allowed) {
    if (k in body && typeof body[k] !== "boolean") return { ok: false, message: `"${k}" must be true or false.` };
  }
  return { ok: true, options: { full: body.full === true, allowShrink: body.allowShrink === true } };
}

// research-server.js arguments: [--port n] [--db path].
// -> { port, db } (db undefined when not given) or throws an Error with a usage message
export function parseServerArgs(argv, { defaultPort }) {
  const out = { port: defaultPort, db: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value.`);
      return v;
    };
    if (a === "--port") {
      const v = value();
      if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > 65535) throw new Error("--port must be an integer from 1 to 65535.");
      out.port = Number(v);
    } else if (a === "--db") {
      out.db = value();
    } else {
      throw new Error(`Unknown argument: ${String(a).slice(0, 50)}`);
    }
  }
  return out;
}

// Error text can carry API text and, for unexpected errors, local paths. Remove
// absolute file paths and cap the length. The result only ever travels inside a
// JSON string value.
// A path starts at a "/" that follows the start of the text or any character
// that cannot be part of a path segment (so "a/b/c" and "https://host/x" are not
// split in the middle). A path containing a space is only removed up to the space.
const ABS_PATH = /(^|[^A-Za-z0-9_/.~-])(?:file:\/\/)?\/(?:[^\s'"/]+\/)+[^\s'"]*/g;
export function publicMessage(text, max = 500) {
  return String(text ?? "").replace(ABS_PATH, "$1<path>").slice(0, max);
}
