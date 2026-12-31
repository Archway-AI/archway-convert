import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { runDbCli } from "../src/cli.ts";
import { DatabaseVerificationError, verifyDatabase } from "../src/migrate.ts";
import { TestPool } from "./support/test-pool.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI_DIST = join(REPO_ROOT, "packages/db/dist/cli.js");
const MIGRATIONS_DIR = join(REPO_ROOT, "packages/db/migrations");

describe("single-source @archwayai/convert-db operational CLI", () => {
  let admin: pg.Client;
  let dbName: string;
  let dbUrl: string;

  beforeAll(async () => {
    const adminUrl = inject("pgAdminUrl");
    admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", () => {});
    await admin.connect();
    dbName = `t_cli_${randomBytes(6).toString("hex")}`;
    await admin.query(`create database ${dbName}`);
    const parsed = new URL(adminUrl);
    parsed.pathname = `/${dbName}`;
    dbUrl = parsed.toString();
  });

  afterAll(async () => {
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  it("fails closed when DATABASE_URL is missing without leaking secrets", async () => {
    const result = await runDbCli(["verify"], {});
    expect(result.exitCode).toBe(1);
    const body = JSON.parse(result.stderr ?? "{}") as { ok: boolean; errorName: string };
    expect(body).toMatchObject({ ok: false, errorName: "CliUsageError" });
  });

  it("enforces SSL for non-loopback production DATABASE_URL unless explicitly opted out", async () => {
    const result = await runDbCli(["verify"], {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://user:supersecretpassword@db.example.com:5432/convert",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain("supersecretpassword");
    expect(result.stderr).toContain("sslmode=require");
  });

  it("runs migrate and verify cleanly against a fresh PG18 database via the CLI", async () => {
    // 1. Fresh DB fails verify before migrate.
    const before = await runDbCli(["verify"], { DATABASE_URL: dbUrl });
    expect(before.exitCode).toBe(1);
    expect(JSON.parse(before.stderr ?? "{}")).toMatchObject({
      ok: false,
      command: "verify",
      reason: "missing_migrations_table",
    });

    // 2. Migrate applies every forward-only SQL file.
    const migrated = await runDbCli(["migrate"], { DATABASE_URL: dbUrl });
    expect(migrated.exitCode).toBe(0);
    const migratedJson = JSON.parse(migrated.stdout ?? "{}") as {
      ok: boolean;
      appliedCount: number;
    };
    expect(migratedJson.ok).toBe(true);
    expect(migratedJson.appliedCount).toBeGreaterThanOrEqual(26);

    // 3. Verify passes on the migrated DB and checks every FORCE RLS table.
    const verified = await runDbCli(["verify"], { DATABASE_URL: dbUrl });
    expect(verified.exitCode).toBe(0);
    const verifiedJson = JSON.parse(verified.stdout ?? "{}") as {
      ok: boolean;
      serverVersionNum: number;
      appliedCount: number;
      rlsTablesChecked: number;
    };
    expect(verifiedJson.ok).toBe(true);
    expect(verifiedJson.serverVersionNum).toBeGreaterThanOrEqual(180_000);
    expect(verifiedJson.appliedCount).toBe(migratedJson.appliedCount);
    expect(verifiedJson.rlsTablesChecked).toBe(30);

    // 4. Tampering with an applied migration fails verifyDatabase with checksum_mismatch.
    const tamperedDir = mkdtempSync(join(tmpdir(), "convert-cli-tamper-"));
    const pool = new TestPool({ connectionString: dbUrl, max: 1 });
    try {
      for (const name of readdirSync(MIGRATIONS_DIR)) {
        copyFileSync(join(MIGRATIONS_DIR, name), join(tamperedDir, name));
      }
      const first = join(tamperedDir, "0001_init.sql");
      writeFileSync(first, `${readFileSync(first, "utf8")}\n-- drift\n`);
      await expect(verifyDatabase(pool, tamperedDir)).rejects.toMatchObject({
        name: "DatabaseVerificationError",
        reason: "checksum_mismatch",
      });
      await expect(verifyDatabase(pool, tamperedDir)).rejects.toBeInstanceOf(
        DatabaseVerificationError,
      );
    } finally {
      await pool.end();
      rmSync(tamperedDir, { recursive: true, force: true });
    }
  });

  it("executes built packages/db/dist/cli.js from the repository root under pnpm strict hoisting", () => {
    expect(existsSync(CLI_DIST), "run pnpm --filter @archwayai/convert-db build first").toBe(true);
    const run = spawnSync(process.execPath, [CLI_DIST, "verify"], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: dbUrl },
      encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
    const body = JSON.parse(run.stdout) as {
      ok: boolean;
      command: string;
      rlsTablesChecked: number;
    };
    expect(body).toMatchObject({ ok: true, command: "verify", rlsTablesChecked: 30 });
  });
});
