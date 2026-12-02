import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openDb } from "../db/db.js";
import { listMigrations, migrate } from "../db/migrate.js";
import { tempDb } from "./helpers.js";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

describe("database", () => {
  test("opens with WAL and foreign keys, migrations are idempotent", () => {
    const t = tempDb();
    cleanups.push(t.cleanup);
    expect(t.db.query("PRAGMA journal_mode").get().journal_mode).toBe("wal");
    expect(t.db.query("PRAGMA foreign_keys").get().foreign_keys).toBe(1);
    expect(migrate(t.db)).toEqual([]);
    const tables = t.db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name);
    for (const name of ["wallets", "wallet_aliases", "markets", "outcome_tokens", "raw_activity", "sync_state", "sync_runs", "schema_migrations"]) {
      expect(tables).toContain(name);
    }
    // foreign keys are enforced
    expect(() => t.db.query("INSERT INTO wallet_aliases (query, address, resolved_via, fetched_at) VALUES ('x', '0x" + "0".repeat(40) + "', 'a', 1)").run()).toThrow();
    // addresses must be lowercase
    expect(() => t.db.query("INSERT INTO wallets (address, resolved_via, created_at, fetched_at) VALUES ('0x" + "A".repeat(40) + "', 'a', 1, 1)").run()).toThrow();
  });

  test("an applied migration that was edited is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "research-mig-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "001_a.sql"), "CREATE TABLE a (x INTEGER);");
    const db = new Database(":memory:");
    expect(migrate(db, { dir })).toEqual(["001_a.sql"]);
    writeFileSync(join(dir, "001_a.sql"), "CREATE TABLE a (x INTEGER, y INTEGER);");
    expect(() => migrate(db, { dir })).toThrow(/edited after it was applied/);
    writeFileSync(join(dir, "001_a.sql"), "CREATE TABLE a (x INTEGER);");
    writeFileSync(join(dir, "002_b.sql"), "CREATE TABLE b (x INTEGER);");
    expect(migrate(db, { dir })).toEqual(["002_b.sql"]);
  });

  test("migration files are numbered and ordered", () => {
    const m = listMigrations();
    expect(m[0].name).toBe("001_init.sql");
    expect(m.map(x => x.version)).toEqual([...m.map(x => x.version)].sort((a, b) => a - b));
  });

  test("raw_activity refuses a second copy of the same (row_hash, dup_ordinal)", () => {
    const t = tempDb();
    cleanups.push(t.cleanup);
    const w = "0x" + "ab".repeat(20);
    t.db.query("INSERT INTO wallets (address, resolved_via, created_at, fetched_at) VALUES (?, 'address', 1, 1)").run(w);
    t.db.query("INSERT INTO sync_runs (wallet, kind, started_at, status) VALUES (?, 'sync', 1, 'running')").run(w);
    const ins = t.db.query(`INSERT INTO raw_activity (query_wallet, stream, seq, ts, type, row_hash, dup_ordinal, payload_json, sync_run_id, fetched_at)
                            VALUES (?, 'activity', ?, 1, 'TRADE', 'h', ?, '{}', 1, 1)`);
    ins.run(w, 0, 0);
    ins.run(w, 1, 1);
    expect(() => ins.run(w, 2, 1)).toThrow();
  });

  test("openDb creates the parent directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "research-open-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDb(join(dir, "nested", "x.db"));
    expect(db.query("SELECT COUNT(*) AS n FROM schema_migrations").get().n).toBeGreaterThan(0);
    db.close();
  });
});
