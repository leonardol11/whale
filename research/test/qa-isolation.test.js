// QA/Security (Phase 2a review): can research/test/isolation.test.js actually fail?
// The guard's rules (isolation-rules.js, shared with the guard so they cannot
// drift) are run against snippets that do reach the network, the bot files or
// the bot's env vars. Each failing case is an evasion the static guard does not catch.
// The guard skips this file, because the snippets below are violations on purpose.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { envViolations, importFindings, netViolations } from "./isolation-rules.js";

const netCaught = src => netViolations(src).length > 0;
const envCaught = src => envViolations(src).length > 0;
const importCaught = src => importFindings(src).some(f =>
  f.dynamic || !(f.spec.startsWith("bun:") || f.spec.startsWith("node:")) || /\.\.\/\.\.\//.test(f.spec));

// Strings are assembled so this file itself does not trip the real guard.
const F = "fe" + "tch";
const I = "imp" + "ort";
const UP = ".." + "/.." + "/lib/";
const NET_EVASIONS = {
  bracket: `const r = await globalThis["${F}"](url);`,
  destructure: `const { ${F}: get } = globalThis; await get(url);`,
  childProcess: `import { execSync } from "node:child_process"; execSync("curl " + url);`,
  bunSpawn: `Bun.spawn(["curl", url]);`,
  bunConnect: `await Bun.connect({ hostname: "x", port: 443, socket: {} });`,
  dns: `import dns from "node:dns"; dns.resolve(host, cb);`,
};
const IMPORT_EVASIONS = {
  dynamicConcat: `const m = await ${I}("${UP}" + "tra" + "der.js");`,
  dynamicVariable: `const p = "${UP}x.js"; await ${I}(p);`,
  exportStarNoSpace: `export*from"${UP}x.js";`,
  createRequire: `import { createRequire } from "node:module"; createRequire(import.meta.url)("${UP}x.js");`,
};
const ENV_EVASIONS = {
  concat: `process.env["CO" + "PY_" + "KEY"]`,
  wholesale: `log(JSON.stringify(process.env));`,
  bunEnv: `Bun.env[name]`,
};

describe("qa: isolation guard coverage", () => {
  for (const [name, src] of Object.entries(NET_EVASIONS)) {
    test(`qa: network evasion "${name}" is detected`, () => expect(netCaught(src)).toBe(true));
  }
  for (const [name, src] of Object.entries(IMPORT_EVASIONS)) {
    test(`qa: import evasion "${name}" is detected`, () => expect(importCaught(src)).toBe(true));
  }
  for (const [name, src] of Object.entries(ENV_EVASIONS)) {
    test(`qa: env evasion "${name}" is detected`, () => expect(envCaught(src)).toBe(true));
  }

  // The planned entrypoint research-server.js (ARCHITECTURE.md §3) lives at the repo
  // root, outside research/, so the guard as written will never scan it.
  test("qa: the isolation guard scans the planned repo-root research-server.js", () => {
    const guard = readFileSync(resolve(import.meta.dir, "isolation.test.js"), "utf8");
    expect(guard.includes("research-server")).toBe(true);
  });

  test("qa (confirm): the guard uses the same rules that are tested here", () => {
    const guard = readFileSync(resolve(import.meta.dir, "isolation.test.js"), "utf8");
    expect(guard.includes(`from "./isolation-rules.js"`)).toBe(true);
    for (const fn of ["netViolations(", "envViolations(", "importFindings("]) expect(guard.includes(fn)).toBe(true);
    expect(existsSync(resolve(import.meta.dir, "..", "sources", "http.js"))).toBe(true);
  });

  // The rules must not fire on ordinary code, or the guard would be switched off in practice.
  test("qa (confirm): ordinary code is not flagged", () => {
    const fine = `import { openDb } from "./db/db.js";\nexport { x } from "./x.js";\nconst refetched = await http.getJson(url); // fetched_at is a column\n`;
    expect(netCaught(fine)).toBe(false);
    expect(envCaught(fine)).toBe(false);
    expect(importFindings(fine)).toEqual([{ spec: "./db/db.js" }, { spec: "./x.js" }]);
  });
});
