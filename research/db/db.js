// Opens the research database (default data/research.db), WAL, foreign keys on,
// and applies pending migrations.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { migrate } from "./migrate.js";

export const DEFAULT_DB_PATH = join(import.meta.dir, "..", "..", "data", "research.db");

export function openDb(path = DEFAULT_DB_PATH, { migrations = true } = {}) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  // NORMAL is durable across a process crash or kill (the case we design for);
  // only an OS crash could lose the last commits, and each commit stays atomic.
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  if (migrations) migrate(db);
  return db;
}

export const nowSec = () => Math.floor(Date.now() / 1000);
