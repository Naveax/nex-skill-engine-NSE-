export interface SqliteDriver {
  readonly kind: string;
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): { changes: number; lastInsertRowid: number };
  get<T = any>(sql: string, params?: unknown[]): T | undefined;
  all<T = any>(sql: string, params?: unknown[]): T[];
  close(): void;
}

/**
 * Opens SQLite with the runtime that is actually available.
 * OpenCode V2 plugins run inside Bun (`bun:sqlite`); the CLI, tests and benchmark
 * harness run inside Node 22.5+ (`node:sqlite`). Both drivers share the subset used here.
 */
export async function openSqlite(path: string): Promise<SqliteDriver> {
  const isBun = typeof (process as any).versions?.bun === "string";
  const candidates = isBun ? ["bun:sqlite", "node:sqlite"] : ["node:sqlite"];
  let lastError: unknown;
  for (const spec of candidates) {
    try {
      const mod: any = await import(spec);
      const db: any = spec === "bun:sqlite" ? new mod.Database(path) : new mod.DatabaseSync(path);
      try {
        db.exec("PRAGMA journal_mode = WAL");
      } catch {
        /* in-memory or read-only paths may ignore WAL */
      }
      try {
        db.exec("PRAGMA busy_timeout = 5000");
      } catch {}
      try {
        db.exec("PRAGMA foreign_keys = ON");
      } catch {}
      const norm = (r: any) => ({
        changes: Number(r?.changes ?? 0),
        lastInsertRowid: Number(r?.lastInsertRowid ?? r?.last_insert_rowid ?? 0),
      });
      return {
        kind: spec,
        exec(sql: string) {
          db.exec(sql);
        },
        run(sql: string, params: unknown[] = []) {
          const stmt = db.prepare(sql);
          return norm(stmt.run(...params));
        },
        get<T>(sql: string, params: unknown[] = []): T | undefined {
          const stmt = db.prepare(sql);
          return stmt.get(...params) as T | undefined;
        },
        all<T>(sql: string, params: unknown[] = []): T[] {
          const stmt = db.prepare(sql);
          return stmt.all(...params) as T[];
        },
        close() {
          db.close();
        },
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`No SQLite driver available (tried ${candidates.join(", ")}): ${String(lastError)}`);
}
