import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
// Advisory lock key scoped to Archway Convert schema migrations.
const MIGRATION_LOCK_KEY = 7_918_450_317;

export interface MigrateResult {
  readonly applied: readonly string[];
}

/**
 * Applies every unapplied `*.sql` migration in lexical order, each in its own transaction.
 * Tracking lives in `public.convert_schema_migrations` so every table inside schema `convert`
 * remains strictly tenant-RLS-enforced.
 */
export async function migrate(
  pool: pg.Pool,
  dir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<MigrateResult> {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .toSorted();

  const client = await pool.connect();
  let destroyClient = false;
  let lockAcquired = false;
  const applied: string[] = [];

  try {
    await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    lockAcquired = true;
    await client.query(`
      create table if not exists public.convert_schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    const existing = await client.query<{ name: string }>(
      "select name from public.convert_schema_migrations",
    );
    const done = new Set(existing.rows.map((row) => row.name));

    for (const file of files) {
      if (done.has(file)) {
        continue;
      }
      const sql = readFileSync(join(dir, file), "utf8");
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query("insert into public.convert_schema_migrations (name) values ($1)", [
          file,
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => {
          destroyClient = true;
        });
        throw error;
      }
      applied.push(file);
    }
  } finally {
    if (lockAcquired) {
      await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {
        destroyClient = true;
      });
    }
    client.release(destroyClient);
  }

  return { applied };
}
