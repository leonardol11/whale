// The static isolation rules, shared by isolation.test.js (which scans the tree)
// and qa-isolation.test.js (which proves the rules catch known evasions), so the
// two cannot drift apart. Every pattern is built by concatenation so that this
// file does not match its own rules.
//
// The rules are deliberately broad. Research code has one network module and no
// reason to touch the global object, spawn processes, open sockets or read the
// environment, so any mention of those is refused rather than analysed.

const NET_PATTERNS = [
  ["a network call", "\\bfe" + "tch\\s*\\("],
  // Any use of the global object: property, bracket access or destructuring.
  ["the global object", "\\bglobal" + "This\\b"],
  ["a Bun network or process API", "\\bBun\\s*\\.\\s*(?:fe" + "tch|conn" + "ect|lis" + "ten|spa" + "wn|udp" + "Socket|\\$)"],
  ["a browser network API", "XMLHttp" + "Request|\\bWeb" + "Socket\\b|\\bEvent" + "Source\\b"],
  ["a node network or process module", "node:(?:htt" + "p|ne" + "t\\b|tl" + "s|dn" + "s|dgr" + "am|child" + "_process|clus" + "ter|worker" + "_threads)"],
].map(([what, source]) => ({ what, re: new RegExp(source) }));

// Reading the environment at all is refused: the bot's variables can be reached
// by a computed name or by dumping the whole object, which a prefix check misses.
const ENV_ACCESS = ["process" + ".env", "Bun" + ".env", "import.meta" + ".env"];
export const BOT_ENV_PREFIXES = ["POLY" + "MARKET_", "CO" + "PY_"];

const STATIC_IMPORT = new RegExp(
  "(?:imp" + "ort|exp" + "ort)\\b[^;]*?from\\s*[\"']([^\"']+)[\"']" + "|" + "imp" + "ort\\s*[\"']([^\"']+)[\"']", "g");
// A call form: the specifier must be one string literal and nothing else.
const CALL_IMPORT = new RegExp("\\b(?:imp" + "ort|requ" + "ire)\\s*\\(\\s*(?:([\"'])([^\"']*)\\1\\s*(\\)))?", "g");
const LOADER_ESCAPE = new RegExp("create" + "Require|node:mod" + "ule|imp" + "ort\\.meta\\.requ" + "ire");

// -> ["a network call", ...] descriptions of what was found
export function netViolations(src) {
  return NET_PATTERNS.filter(p => p.re.test(src)).map(p => p.what);
}

// -> descriptions of environment access and of the bot's variable names
export function envViolations(src) {
  return [
    ...ENV_ACCESS.filter(t => src.includes(t)).map(t => `reads the environment (${t})`),
    ...BOT_ENV_PREFIXES.filter(p => src.includes(p)).map(p => `mentions ${p}`),
  ];
}

// -> [{ spec }] for literal specifiers, [{ dynamic }] for anything that cannot be
// resolved by reading the source (a computed specifier, a second module loader).
export function importFindings(src) {
  const out = [];
  for (const m of src.matchAll(STATIC_IMPORT)) out.push({ spec: m[1] ?? m[2] });
  for (const m of src.matchAll(CALL_IMPORT)) {
    if (m[3]) out.push({ spec: m[2] });
    else out.push({ dynamic: "a computed module specifier" });
  }
  if (LOADER_ESCAPE.test(src)) out.push({ dynamic: "a second module loader" });
  return out;
}
