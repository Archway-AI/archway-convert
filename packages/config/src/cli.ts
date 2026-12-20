#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { computeProfileDigest, serializeCanonicalProfile } from "./canonical.ts";
import {
  CONFIG_CLI_USAGE,
  DATABASE_URL_ARGV_REFUSAL,
  readUserFile,
  redactSensitive,
  requireDatabaseTls,
  runConfigCli,
  runMcpCli,
  secretsFromEnv,
} from "./config-cli.ts";
import { planProfileDiff } from "./diff.ts";
import { parseConvertProfile } from "./schema.ts";
import {
  applyProfile,
  ConfigConflictError,
  ConfigValidationError,
  exportProfile,
  planProfile,
} from "./service.ts";

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (chunk) => process.stderr.write(chunk),
};

const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "confirm",
  "no-switch-role",
  "force",
  "profile-only",
  "help",
]);
const VALUE_FLAGS = new Set(["tenant-id", "expected-version", "expected-digest", "actor"]);

interface ParsedArgs {
  readonly command: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token.startsWith("--")) {
      const raw = token.slice(2);
      const eqIdx = raw.indexOf("=");
      const name = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : raw.slice(eqIdx + 1);

      if (name === "database-url") throw new Error(DATABASE_URL_ARGV_REFUSAL);
      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineValue !== undefined) {
          throw new Error(`Flag --${name} does not accept a value`);
        }
        flags.set(name, true);
      } else if (VALUE_FLAGS.has(name)) {
        if (inlineValue !== undefined) {
          flags.set(name, inlineValue);
        } else {
          const next = rest[i + 1];
          if (next === undefined || next.startsWith("--")) {
            throw new Error(`Missing value for flag --${name}`);
          }
          flags.set(name, next);
          i++;
        }
      } else {
        throw new Error(`Unknown flag: --${name}`);
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

function sanitizeMessage(message: string): string {
  return redactSensitive(message, secretsFromEnv());
}

function readJsonFile(filePath: string): unknown {
  const text = readUserFile(filePath, "profile");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Malformed JSON in profile file: ${filePath}`);
  }
}

function getStringFlag(
  flags: ReadonlyMap<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function requireDbConnection(flags: ReadonlyMap<string, string | boolean>): {
  databaseUrl: string;
  tenantId: string;
  switchRole: boolean;
} {
  const databaseUrl = process.env["DATABASE_URL"];
  const tenantId = getStringFlag(flags, "tenant-id");
  if (!databaseUrl) {
    throw new Error("Missing DATABASE_URL environment variable");
  }
  if (!tenantId) {
    throw new Error("Missing required --tenant-id <uuid>");
  }
  return {
    databaseUrl: requireDatabaseTls(databaseUrl),
    tenantId,
    switchRole: flags.get("no-switch-role") !== true,
  };
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  try {
    if (argv[0] === "config") return await runConfigCli(argv.slice(1), io);
    if (argv[0] === "mcp") return await runMcpCli(argv.slice(1), io);
    const { command, positionals, flags } = parseArgv(argv);
    if (!command || command === "help" || flags.get("help") === true) {
      io.stdout(
        [
          "Usage: archway-convert-config <command> [options]",
          "",
          "Commands:",
          "  validate <file>                                 Validate convert-profile.json (schema, refs, secrets/PII)",
          "  canonicalize <file>                             Print deterministic canonical JSON",
          "  diff <currentFile> <desiredFile>                Offline dry-run diff between two profile files",
          "  diff <desiredFile> --tenant-id <uuid>           Live dry-run diff against PostgreSQL 18 tenant",
          "  export --tenant-id <uuid> [--profile-only]      Export canonical profile from PostgreSQL 18",
          "  apply <file> --tenant-id <uuid> [flags]         Idempotent transactional apply; dry-run unless --confirm (--expected-version, --expected-digest, --force, --actor)",
          CONFIG_CLI_USAGE,
          "",
        ].join("\n"),
      );
      return 0;
    }

    if (command === "validate") {
      const file = positionals[0];
      if (!file || positionals.length !== 1) {
        throw new Error("Usage: validate <file>");
      }
      const parsed = parseConvertProfile(readJsonFile(file));
      if (!parsed.ok) {
        io.stdout(`${JSON.stringify({ valid: false, errors: parsed.errors }, null, 2)}\n`);
        return 1;
      }
      io.stdout(
        `${JSON.stringify({ valid: true, schemaVersion: parsed.value.schemaVersion, digest: computeProfileDigest(parsed.value) }, null, 2)}\n`,
      );
      return 0;
    }

    if (command === "canonicalize") {
      const file = positionals[0];
      if (!file || positionals.length !== 1) {
        throw new Error("Usage: canonicalize <file>");
      }
      const parsed = parseConvertProfile(readJsonFile(file));
      if (!parsed.ok) {
        throw new ConfigValidationError(parsed.errors);
      }
      io.stdout(serializeCanonicalProfile(parsed.value));
      return 0;
    }

    if (command === "diff") {
      if (flags.has("tenant-id")) {
        if (positionals.length !== 1) {
          throw new Error("Usage: diff <desiredFile> --tenant-id <uuid>");
        }
        const { databaseUrl, tenantId, switchRole } = requireDbConnection(flags);
        const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
        try {
          const result = await planProfile(pool, tenantId, readJsonFile(positionals[0]!), {
            switchRole,
          });
          io.stdout(`${JSON.stringify(result, null, 2)}\n`);
          return result.plan.valid ? 0 : 1;
        } finally {
          await pool.end();
        }
      }

      if (positionals.length !== 2) {
        throw new Error(
          "Usage: diff <currentFile> <desiredFile> | diff <desiredFile> --tenant-id <uuid>",
        );
      }
      const currentParsed = parseConvertProfile(readJsonFile(positionals[0]!));
      if (!currentParsed.ok) {
        throw new ConfigValidationError(currentParsed.errors);
      }
      const plan = planProfileDiff(currentParsed.value, readJsonFile(positionals[1]!));
      io.stdout(`${JSON.stringify(plan, null, 2)}\n`);
      return plan.valid ? 0 : 1;
    }

    if (command === "export") {
      const { databaseUrl, tenantId, switchRole } = requireDbConnection(flags);
      const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
      try {
        const result = await exportProfile(pool, tenantId, { switchRole });
        if (flags.get("profile-only") === true) {
          io.stdout(serializeCanonicalProfile(result.profile));
        } else {
          io.stdout(`${JSON.stringify(result, null, 2)}\n`);
        }
        return 0;
      } finally {
        await pool.end();
      }
    }

    if (command === "apply") {
      const file = positionals[0];
      if (!file || positionals.length !== 1) {
        throw new Error(
          "Usage: apply <file> --tenant-id <uuid> [--expected-version N] [--expected-digest HEX] [--confirm]",
        );
      }
      const { databaseUrl, tenantId, switchRole } = requireDbConnection(flags);
      const expectedVersionRaw = getStringFlag(flags, "expected-version");
      let expectedVersion: number | undefined;
      if (expectedVersionRaw !== undefined) {
        if (!/^\d+$/.test(expectedVersionRaw)) {
          throw new Error("--expected-version must be a non-negative integer");
        }
        expectedVersion = Number(expectedVersionRaw);
      }
      const expectedDigest = getStringFlag(flags, "expected-digest");
      const actor = getStringFlag(flags, "actor") ?? "cli";
      // A live write is opt-in: without --confirm this is a dry run, whatever else is on the command line.
      const confirm = flags.get("confirm") === true;
      if (confirm && flags.get("dry-run") === true) {
        throw new Error("--confirm and --dry-run are mutually exclusive");
      }
      const force = flags.get("force") === true;
      if (force && !confirm) {
        throw new Error("--force overrides a safety check, so it also requires --confirm");
      }
      const dryRun = !confirm;

      const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
      try {
        const result = await applyProfile(pool, tenantId, readJsonFile(file), {
          expectedVersion,
          expectedDigest,
          actor,
          dryRun,
          force,
          switchRole,
        });
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      } finally {
        await pool.end();
      }
    }

    throw new Error(`Unknown command: ${command}`);
  } catch (error) {
    if (error instanceof ConfigConflictError) {
      io.stderr(
        `${JSON.stringify({ error: "conflict", message: sanitizeMessage(error.message), actualVersion: error.actualVersion, actualDigest: error.actualDigest }, null, 2)}\n`,
      );
      return 2;
    }
    if (error instanceof ConfigValidationError) {
      // Validation errors quote the offending profile, which can hold a connection string or a bearer token.
      io.stderr(
        `${JSON.stringify({ error: "validation_failed", errors: error.errors.map(sanitizeMessage) }, null, 2)}\n`,
      );
      return 1;
    }
    const message =
      error instanceof Error ? sanitizeMessage(error.message) : "CLI execution failed";
    io.stderr(`${JSON.stringify({ error: "cli_error", message }, null, 2)}\n`);
    return 1;
  }
}

function isDirectInvocation(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
