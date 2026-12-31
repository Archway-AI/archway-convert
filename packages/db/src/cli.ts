import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import {
  DatabaseVerificationError,
  migrate,
  MigrationChecksumError,
  verifyDatabase,
} from "./migrate.ts";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const STRICT_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

export type DbCliCommand = "migrate" | "verify";

export interface DbCliOutcome {
  readonly exitCode: number;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

function usageText(): string {
  return [
    "Usage: archway-convert-db <migrate|verify> [--migrations-dir <path>]",
    "",
    "Single-source PostgreSQL 18 operational CLI backed by @archwayai/convert-db.",
    "Reads DATABASE_URL from the environment (never pass credentials as CLI arguments).",
    "",
    "Commands:",
    "  migrate   Apply pending forward-only SQL migrations under advisory lock.",
    "  verify    Read-only check of PG18 version, migration ledger checksums, and FORCE RLS.",
  ].join("\n");
}

function validateDatabaseUrl(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env["DATABASE_URL"]?.trim();
  if (!raw) {
    throw new CliUsageError("DATABASE_URL environment variable is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliUsageError("DATABASE_URL must be a valid postgres:// or postgresql:// URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new CliUsageError("DATABASE_URL must use postgres:// or postgresql://");
  }
  if (
    env["NODE_ENV"] === "production" &&
    env["CONVERT_DATABASE_SSL_OPTIONAL"] !== "true" &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase() ?? "";
    if (!STRICT_SSL_MODES.has(sslMode)) {
      throw new CliUsageError(
        "Production non-loopback DATABASE_URL requires sslmode=require, verify-ca, or verify-full (or CONVERT_DATABASE_SSL_OPTIONAL=true)",
      );
    }
  }
  return raw;
}

function parseArgs(argv: readonly string[]):
  | { readonly help: true }
  | {
      readonly help: false;
      readonly command: DbCliCommand;
      readonly migrationsDir: string | undefined;
    } {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { help: true };
  }
  const command = argv[0];
  if (command !== "migrate" && command !== "verify") {
    throw new CliUsageError(`Unknown command "${command}". Expected "migrate" or "verify".`);
  }
  let migrationsDir: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--migrations-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new CliUsageError("--migrations-dir requires a directory path");
      }
      migrationsDir = resolve(next);
      i++;
      continue;
    }
    throw new CliUsageError(`Unknown argument "${arg}"`);
  }
  return { help: false, command, migrationsDir };
}

function redactCliFailure(command: string, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const errorName = error instanceof Error ? error.name : "UnknownError";
  const errorCode = typeof code === "string" || typeof code === "number" ? code : null;
  // Never print raw driver error messages that could contain URLs, hosts, or credentials.
  const safeMessage =
    error instanceof CliUsageError ||
    error instanceof MigrationChecksumError ||
    error instanceof DatabaseVerificationError
      ? error.message
      : "Database operation failed";
  const reason = error instanceof DatabaseVerificationError ? error.reason : undefined;
  return JSON.stringify({
    ok: false,
    command,
    errorName,
    errorCode,
    ...(reason ? { reason } : {}),
    message: safeMessage,
  });
}

export async function runDbCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<DbCliOutcome> {
  let commandForError = argv[0] ?? "help";
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      return { exitCode: 0, stdout: `${usageText()}\n` };
    }
    commandForError = parsed.command;
    const connectionString = validateDatabaseUrl(env);
    const pool = new pg.Pool({
      connectionString,
      max: 1,
      connectionTimeoutMillis: 10_000,
    });
    pool.on("error", () => {});
    try {
      if (parsed.command === "migrate") {
        const result = await migrate(pool, parsed.migrationsDir);
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            ok: true,
            command: "migrate",
            appliedCount: result.applied.length,
            applied: result.applied,
          })}\n`,
        };
      }
      const result = await verifyDatabase(pool, parsed.migrationsDir);
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({
          ok: true,
          command: "verify",
          ...result,
        })}\n`,
      };
    } finally {
      await pool.end().catch(() => {});
    }
  } catch (error) {
    return {
      exitCode: 1,
      stderr: `${redactCliFailure(commandForError, error)}\n`,
    };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runDbCli(process.argv.slice(2), process.env).then((outcome) => {
    if (outcome.stdout) process.stdout.write(outcome.stdout);
    if (outcome.stderr) process.stderr.write(outcome.stderr);
    process.exitCode = outcome.exitCode;
  });
}
