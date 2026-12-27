import { createHash } from "node:crypto";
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

/** An already-applied migration file no longer matches the SHA-256 recorded when it ran, or has gone missing. */
export class MigrationChecksumError extends Error {
  readonly migration: string;
  constructor(migration: string, reason: "changed" | "missing" = "changed") {
    super(
      reason === "missing"
        ? `Missing applied migration file: ${migration}`
        : `Migration ${migration} changed after it was applied`,
    );
    this.name = "MigrationChecksumError";
    this.migration = migration;
  }
}

const sha256 = (sql: string): string => createHash("sha256").update(sql, "utf8").digest("hex");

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
    .filter((name) => name.endsWith(".sql") && name !== "schema.sql")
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

    await client.query(
      "alter table public.convert_schema_migrations add column if not exists checksum text",
    );

    const existing = await client.query<{ name: string; checksum: string | null }>(
      "select name, checksum from public.convert_schema_migrations",
    );
    const done = new Map(existing.rows.map((row) => [row.name, row.checksum]));
    // A recorded migration with no file on disk means this build is older than (or diverged from) the database.
    const onDisk = new Set(files);
    for (const name of [...done.keys()].toSorted()) {
      if (!onDisk.has(name)) throw new MigrationChecksumError(name, "missing");
    }

    for (const file of files) {
      const sql = readFileSync(join(dir, file), "utf8");
      const checksum = sha256(sql);
      if (done.has(file)) {
        const recorded = done.get(file);
        if (recorded === null || recorded === undefined) {
          // Applied before checksums existed: trust the current file once and pin it.
          await client.query(
            "update public.convert_schema_migrations set checksum = $2 where name = $1 and checksum is null",
            [file, checksum],
          );
        } else if (recorded !== checksum) {
          throw new MigrationChecksumError(file);
        }
        continue;
      }
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query(
          "insert into public.convert_schema_migrations (name, checksum) values ($1, $2)",
          [file, checksum],
        );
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
