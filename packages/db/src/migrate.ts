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

export interface VerifyDatabaseResult {
  readonly serverVersionNum: number;
  readonly appliedCount: number;
  readonly latestMigration: string | null;
  readonly rlsTablesChecked: number;
}

export interface DatabaseVerificationDetails {
  readonly reason:
    | "unsupported_pg_version"
    | "missing_migrations_table"
    | "pending_migrations"
    | "missing_migration_file"
    | "checksum_mismatch"
    | "missing_tenant_helper"
    | "missing_rls";
  readonly items?: readonly string[] | undefined;
}

/** Raised when live PostgreSQL schema, migration ledger, or FORCE RLS invariants fail verification. */
export class DatabaseVerificationError extends Error {
  readonly reason: DatabaseVerificationDetails["reason"];
  readonly items: readonly string[];

  constructor(message: string, details: DatabaseVerificationDetails) {
    super(message);
    this.name = "DatabaseVerificationError";
    this.reason = details.reason;
    this.items = details.items ?? [];
  }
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

/**
 * Read-only verification of live PostgreSQL 18 readiness: server version >= 18, complete and
 * checksum-verified migration ledger against disk, `public.archway_tenant_id()` presence, and
 * `ENABLE + FORCE ROW LEVEL SECURITY` on every `convert.*` and `public.workflow_*` table.
 */
export async function verifyDatabase(
  pool: pg.Pool,
  dir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<VerifyDatabaseResult> {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql") && name !== "schema.sql")
    .toSorted();

  const versionRes = await pool.query<{ version_num: number }>(
    "select current_setting('server_version_num')::int as version_num",
  );
  const serverVersionNum = versionRes.rows[0]?.version_num ?? 0;
  if (serverVersionNum < 180_000) {
    throw new DatabaseVerificationError(
      `PostgreSQL 18+ is required (server_version_num=${serverVersionNum})`,
      { reason: "unsupported_pg_version" },
    );
  }

  const ledgerCheck = await pool.query<{ reg: string | null }>(
    "select to_regclass('public.convert_schema_migrations')::text as reg",
  );
  if (!ledgerCheck.rows[0]?.reg) {
    throw new DatabaseVerificationError(
      "Migration ledger public.convert_schema_migrations does not exist; run pnpm db:migrate",
      { reason: "missing_migrations_table" },
    );
  }

  const existing = await pool.query<{ name: string; checksum: string | null }>(
    "select name, checksum from public.convert_schema_migrations order by name asc",
  );
  const done = new Map(existing.rows.map((row) => [row.name, row.checksum]));
  const onDisk = new Set(files);

  const missingOnDisk = [...done.keys()].filter((name) => !onDisk.has(name)).toSorted();
  if (missingOnDisk.length > 0) {
    throw new DatabaseVerificationError(
      `Database contains applied migrations missing from disk: ${missingOnDisk.join(", ")}`,
      { reason: "missing_migration_file", items: missingOnDisk },
    );
  }

  const pending = files.filter((file) => !done.has(file));
  if (pending.length > 0) {
    throw new DatabaseVerificationError(
      `Database has ${pending.length} unapplied migration(s): ${pending.join(", ")}. Run pnpm db:migrate`,
      { reason: "pending_migrations", items: pending },
    );
  }

  const mismatches: string[] = [];
  for (const file of files) {
    const expected = sha256(readFileSync(join(dir, file), "utf8"));
    const recorded = done.get(file);
    if (!recorded || recorded !== expected) {
      mismatches.push(file);
    }
  }
  if (mismatches.length > 0) {
    throw new DatabaseVerificationError(
      `Migration checksum mismatch or missing checksum for: ${mismatches.join(", ")}`,
      { reason: "checksum_mismatch", items: mismatches },
    );
  }

  const helperRes = await pool.query<{ oid: string | null }>(
    "select to_regprocedure('public.archway_tenant_id()')::text as oid",
  );
  if (!helperRes.rows[0]?.oid) {
    throw new DatabaseVerificationError(
      "Required PG18 RLS helper public.archway_tenant_id() is missing",
      { reason: "missing_tenant_helper" },
    );
  }

  const rlsRes = await pool.query<{
    tbl: string;
    rls: boolean;
    force_rls: boolean;
  }>(`
    select n.nspname || '.' || c.relname as tbl,
           c.relrowsecurity as rls,
           c.relforcerowsecurity as force_rls
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p')
       and (
         n.nspname = 'convert'
         or (n.nspname = 'public' and c.relname in ('workflow_runs', 'workflow_steps', 'workflow_signals'))
       )
     order by 1
  `);
  const unguarded = rlsRes.rows.filter((row) => !row.rls || !row.force_rls).map((row) => row.tbl);
  if (rlsRes.rows.length === 0 || unguarded.length > 0) {
    throw new DatabaseVerificationError(
      unguarded.length > 0
        ? `Tables missing ENABLE+FORCE ROW LEVEL SECURITY: ${unguarded.join(", ")}`
        : "No Convert application tables found during RLS verification",
      { reason: "missing_rls", items: unguarded },
    );
  }

  return {
    serverVersionNum,
    appliedCount: files.length,
    latestMigration: files.at(-1) ?? null,
    rlsTablesChecked: rlsRes.rows.length,
  };
}
