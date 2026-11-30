import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
/** D1-compatible transactional test/dev implementation, backed by real SQLite. */
export function localDatabase(path = ":memory:") {
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA foreign_keys=ON");
  sqlite.exec("CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY)");
  if (sqlite.prepare("SELECT name FROM sqlite_master WHERE name='sessions'").get())
    sqlite.prepare("INSERT OR IGNORE INTO local_migrations VALUES(?)").run("0001_commercial.sql");
  for (const file of readdirSync(new URL("../migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    if (sqlite.prepare("SELECT name FROM local_migrations WHERE name=?").get(file)) continue;
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
      sqlite.prepare("INSERT INTO local_migrations VALUES(?)").run(file);
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  function prepare(sql) {
    let params = [];
    return {
      bind(...values) {
        params = values;
        return this;
      },
      async first() {
        return sqlite.prepare(sql).get(...params) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...params) };
      },
      async run() {
        const r = sqlite.prepare(sql).run(...params);
        return { meta: { changes: Number(r.changes) } };
      },
      _execute() {
        return sqlite.prepare(sql).run(...params);
      },
    };
  }
  return {
    prepare,
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((s) => s._execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    close() {
      sqlite.close();
    },
    sqlite,
  };
}
