// Applies research/db/migrations/NNN_name.sql in order, each in its own
// transaction. An applied migration whose file changed is an error: migrations
// are append-only.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dir, "migrations");

export function listMigrations(dir = DIR) {
  return readdirSync(dir)
    .filter(f => /^\d{3}_[\w-]+\.sql$/.test(f))
    .sort()
    .map(file => {
      const sql = readFileSync(join(dir, file), "utf8");
      return { version: Number(file.slice(0, 3)), name: file, sql, checksum: sha256(sql) };
    });
}

function sha256(text) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

export function migrate(db, { dir = DIR, now = () => Math.floor(Date.now() / 1000) } = {}) {
  db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
  const applied = new Map(db.query("SELECT version, name, checksum FROM schema_migrations").all().map(r => [r.version, r]));
  const done = [];
  const available = listMigrations(dir);
  const versions = new Map();
  for (const m of available) {
    if (versions.has(m.version)) throw new Error(`Migrations ${versions.get(m.version)} and ${m.name} share the number ${m.version}.`);
    versions.set(m.version, m.name);
  }
  for (const [version, prior] of applied) {
    if (!versions.has(version)) throw new Error(`Migration ${prior.name} was applied to this database but its file is gone. Migrations are append-only.`);
  }
  for (const m of available) {
    const prior = applied.get(m.version);
    if (prior) {
      if (prior.checksum !== m.checksum) {
        throw new Error(`Migration ${m.name} was edited after it was applied (checksum differs). Add a new migration instead.`);
      }
      continue;
    }
    db.transaction(() => {
      db.run(m.sql);
      db.query("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(m.version, m.name, m.checksum, now());
    }).immediate();
    done.push(m.name);
  }
  return done;
}
