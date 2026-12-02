// Static guards: one network chokepoint, and no path from research code to the copy bot.
// The rules themselves live in isolation-rules.js.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { envViolations, importFindings, netViolations } from "./isolation-rules.js";

const ROOT = resolve(import.meta.dir, "..");
const REPO = resolve(ROOT, "..");
// The planned entrypoint lives at the repo root, outside research/, and is held
// to the same rules from the day it exists.
const ENTRYPOINT = resolve(REPO, "research-server.js");

function files(dir) {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(m?js|ts|sql)$/.test(name) ? [p] : [];
  });
}

const ALL = [...files(ROOT), ...(existsSync(ENTRYPOINT) ? [ENTRYPOINT] : [])];
const rel = p => relative(ROOT, p);
const BOT_NAMES = ["exc" + "hange", "tra" + "der", "ri" + "sk", "siz" + "ing", "whale-" + "score"];
const BOT_FILES = BOT_NAMES.map(f => resolve(REPO, "lib", f + ".js"));
const SESSION_SCRIPT = "authorize-" + "session-key";

// Exceptions, each for one stated reason. A function receives the file's text
// and returns the text the rule should see.
const HTTP = join("sources", "http.js");
const SAMPLES = join("test", "qa-isolation.test.js"); // a list of deliberate violations, as strings
const RUNS_CLI = join("test", "qa-sync.test.js");
const CLI_SPAWN = "Bun.spa" + 'wnSync(["bun", new URL("../cli.js", import.meta.url).pathname';
const NET_EXCEPTIONS = {
  [HTTP]: () => "", // the one network module
  [SAMPLES]: () => "",
  [RUNS_CLI]: text => text.replaceAll(CLI_SPAWN, ""), // starts our own CLI to read its output
};
const visible = (p, exceptions) => {
  const text = readFileSync(p, "utf8");
  return exceptions[rel(p)] ? exceptions[rel(p)](text) : text;
};

describe("isolation", () => {
  test("research/ has source files to check", () => {
    expect(ALL.length).toBeGreaterThan(10);
    expect(ALL.map(rel)).toContain(HTTP);
  });

  test("only sources/http.js performs network requests, and nothing spawns processes or opens sockets", () => {
    const offenders = ALL.flatMap(p => netViolations(visible(p, NET_EXCEPTIONS)).map(what => `${rel(p)}: ${what}`));
    expect(offenders).toEqual([]);
  });

  test("no import reaches outside research/ (so never lib/, scripts/ or the copy bot)", () => {
    const bad = [];
    for (const p of ALL.filter(f => /\.m?js$/.test(f) && rel(f) !== SAMPLES)) {
      for (const found of importFindings(readFileSync(p, "utf8"))) {
        if (found.dynamic) {
          bad.push(`${rel(p)} uses ${found.dynamic}`);
          continue;
        }
        const s = found.spec;
        if (s.startsWith("bun:") || s.startsWith("node:")) continue;
        if (!s.startsWith(".")) {
          bad.push(`${rel(p)} imports package ${s}`);
          continue;
        }
        const target = resolve(dirname(p), s);
        if (!target.startsWith(ROOT + "/")) bad.push(`${rel(p)} imports ${relative(REPO, target)}`);
        if (BOT_FILES.includes(target) || target.startsWith(resolve(REPO, "scripts"))) bad.push(`${rel(p)} imports bot code`);
      }
    }
    expect(bad).toEqual([]);
  });

  test("nothing reads the environment or refers to the bot's env vars or files", () => {
    const bad = [];
    for (const p of ALL) {
      const text = readFileSync(p, "utf8");
      for (const what of envViolations(visible(p, { [SAMPLES]: () => "" }))) bad.push(`${rel(p)} ${what}`);
      for (const f of BOT_NAMES) {
        if (text.includes(`lib/${f}.js`) || text.includes(`/${f}.js"`) || text.includes(`/${f}.js'`)) bad.push(`${rel(p)} mentions bot file ${f}.js`);
      }
      if (text.includes(SESSION_SCRIPT)) bad.push(`${rel(p)} mentions the session key script`);
    }
    expect(bad).toEqual([]);
  });
});
