import { readFileSync } from "node:fs";
import pg from "pg";
import {
  ConfigV1Error,
  diffConvertConfigV1,
  generateConvertConfigV1JsonSchema,
  validateConvertConfigV1,
  type ConvertConfigDocumentV1,
} from "./envelope-v1.ts";
import { runConvertConfigMcpStdio } from "./mcp.ts";
import { applyConfigV1, diffConfigV1, exportConfigV1 } from "./service-v1.ts";

export interface ConfigCliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

const BOOLEAN_FLAGS = new Set([
  "prune",
  "dry-run",
  "confirm",
  "partial",
  "config-only",
  "no-switch-role",
]);
const VALUE_FLAGS = new Set([
  "database-url",
  "url",
  "tenant-id",
  "overlay",
  "current",
  "expected-revision",
  "plan-hash",
  "idempotency-key",
  "actor",
]);

type Flags = ReadonlyMap<string, string | true>;

function parseArgs(argv: readonly string[]): { positionals: string[]; flags: Flags } {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const raw = token.slice(2);
    const eq = raw.indexOf("=");
    const name = eq === -1 ? raw : raw.slice(0, eq);
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) throw new Error(`Flag --${name} does not accept a value`);
      flags.set(name, true);
    } else if (VALUE_FLAGS.has(name)) {
      const value = eq === -1 ? argv[++i] : raw.slice(eq + 1);
      if (value === undefined || (eq === -1 && value.startsWith("--"))) {
        throw new Error(`Missing value for flag --${name}`);
      }
      flags.set(name, value);
    } else {
      throw new Error(`Unknown flag: --${name}`);
    }
  }
  return { positionals, flags };
}

const str = (flags: Flags, name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

function readJson(path: string, label: string): unknown {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Malformed JSON in ${label} file: ${path}`);
  }
}

function readOverlay(flags: Flags): Record<string, unknown> | null {
  const path = str(flags, "overlay");
  if (path === undefined) return null;
  const overlay = readJson(path, "overlay");
  if (overlay === null || typeof overlay !== "object" || Array.isArray(overlay)) {
    throw new Error("Overlay file must contain a JSON object");
  }
  return overlay as Record<string, unknown>;
}

function oneFile(positionals: readonly string[], usage: string): string {
  if (positionals.length !== 1) throw new Error(`Usage: ${usage}`);
  return positionals[0]!;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * `--url` must be `https:`, or `http:` on loopback, with no embedded credentials, query or fragment. The error
 * never echoes the value, which may itself carry credentials.
 */
export function parseAdminBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("--url must be an absolute https:// URL (or http:// on loopback)");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("--url must not embed credentials; pass the token via CONVERT_ADMIN_TOKEN");
  }
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase()));
  if (!secure) {
    throw new Error(
      "--url must use https:// (plain http:// is only allowed for 127.0.0.1, localhost or [::1])",
    );
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error("--url must not include a query string or fragment");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Strips bearer tokens, credential-bearing URLs, database URLs and the known admin token from `text`. */
export function redactSensitive(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("[REDACTED]");
  }
  return out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@[^\s/"]+/gi, "[REDACTED_URL]")
    .replace(/\b(?:postgres|postgresql):\/\/[^\s"]+/gi, "[REDACTED_DATABASE_URL]");
}

type Target =
  | { kind: "db"; databaseUrl: string; tenantId: string; switchRole: boolean }
  | { kind: "http"; baseUrl: string; tenantId: string; token: string };

function requireTarget(flags: Flags): Target {
  const tenantId = str(flags, "tenant-id");
  if (!tenantId) throw new Error("Missing required --tenant-id <uuid>");
  const url = str(flags, "url");
  const databaseUrl = str(flags, "database-url");
  if (url !== undefined && databaseUrl !== undefined) {
    throw new Error("Use either --url or --database-url, not both");
  }
  if (url !== undefined) {
    const token = process.env["CONVERT_ADMIN_TOKEN"];
    if (!token) throw new Error("HTTP mode reads the bearer token from CONVERT_ADMIN_TOKEN");
    return { kind: "http", baseUrl: parseAdminBaseUrl(url), tenantId, token };
  }
  const resolvedDb = databaseUrl ?? process.env["DATABASE_URL"];
  if (!resolvedDb) {
    throw new Error("Missing --database-url (or DATABASE_URL), or --url for the HTTP API");
  }
  return {
    kind: "db",
    databaseUrl: resolvedDb,
    tenantId,
    switchRole: flags.get("no-switch-role") !== true,
  };
}

class HttpFailure extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function http(
  target: Extract<Target, { kind: "http" }>,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${target.baseUrl}${path}`, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${target.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    // Transport errors can quote the URL or request headers; report only the origin.
    throw new Error(`HTTP request to ${new URL(target.baseUrl).origin} failed`);
  }
  // Every response, success or failure, is redacted before it can reach stdout or stderr: a server that echoes
  // the bearer token back must not leak it through the CLI. The original text is parsed first (redacting raw text
  // would splice an unquoted marker into the JSON and break it); the reviver checks each number's source text as
  // well as its value, since digits past double precision or scientific notation hide the token from either alone.
  const text = await res.text();
  const secrets = [target.token];
  let redacted: unknown;
  try {
    const parsed = JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
      typeof value === "number" && numberLeaks(value, context?.source, secrets)
        ? "[REDACTED]"
        : value,
    ) as unknown;
    redacted = redactDeep(parsed, secrets);
  } catch {
    // Non-JSON bodies are reported as redacted text.
    redacted = redactSensitive(text, secrets);
  }
  if (!res.ok) throw new HttpFailure(res.status, redacted);
  return redacted;
}

function numberLeaks(
  value: number,
  source: string | undefined,
  secrets: readonly string[],
): boolean {
  const text = String(value);
  return (
    redactSensitive(text, secrets) !== text ||
    (source !== undefined && redactSensitive(source, secrets) !== source)
  );
}

/** Redacts every string and number (keys included) in a parsed JSON value, so escaping can never hide a secret. */
function redactDeep(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactSensitive(value, secrets);
  if (typeof value === "number")
    return numberLeaks(value, undefined, secrets) ? "[REDACTED]" : value;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redactSensitive(key, secrets),
        redactDeep(item, secrets),
      ]),
    );
  }
  return value;
}

async function withPool<T>(databaseUrl: string, run: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

async function exportCommand(flags: Flags): Promise<unknown> {
  const target = requireTarget(flags);
  if (target.kind === "http") {
    return http(
      target,
      "GET",
      `/v1/config/export?format=v1&tenantId=${encodeURIComponent(target.tenantId)}`,
    );
  }
  return withPool(target.databaseUrl, (pool) =>
    exportConfigV1(pool, target.tenantId, { switchRole: target.switchRole }),
  );
}

async function planCommand(file: string, flags: Flags): Promise<{ in_sync: boolean }> {
  const desired = readJson(file, "config");
  const overlay = readOverlay(flags);
  const prune = flags.get("prune") === true;
  const currentPath = str(flags, "current");
  if (currentPath !== undefined) {
    const current = validateConvertConfigV1(readJson(currentPath, "current config"));
    if (!current.valid || !current.document) {
      throw new ConfigV1Error("VALIDATION_FAILED", "--current must be a complete, valid config", {
        errors: current.valid ? ["resources: every section is required"] : current.errors,
      });
    }
    return diffConvertConfigV1(current.document, desired, { overlay, prune });
  }
  const target = requireTarget(flags);
  if (target.kind === "http") {
    return (await http(target, "POST", "/v1/config/diff", {
      tenantId: target.tenantId,
      config: desired,
      ...(overlay ? { overlay } : {}),
      prune,
    })) as { in_sync: boolean };
  }
  return withPool(target.databaseUrl, (pool) =>
    diffConfigV1(pool, target.tenantId, desired, {
      overlay,
      prune,
      switchRole: target.switchRole,
    }),
  );
}

async function applyCommand(file: string, flags: Flags): Promise<unknown> {
  const confirm = flags.get("confirm") === true;
  if (confirm && flags.get("dry-run") === true) {
    throw new Error("--confirm and --dry-run are mutually exclusive");
  }
  const expectedRevision = str(flags, "expected-revision");
  const planHash = str(flags, "plan-hash");
  const idempotencyKey = str(flags, "idempotency-key");
  if (confirm && (!expectedRevision || !planHash)) {
    throw new Error("A live apply needs --confirm, --expected-revision and --plan-hash");
  }
  const dryRun = !confirm;
  const desired = readJson(file, "config");
  const overlay = readOverlay(flags);
  const prune = flags.get("prune") === true;
  const target = requireTarget(flags);
  if (target.kind === "http") {
    return http(target, "POST", "/v1/config/apply", {
      tenantId: target.tenantId,
      config: desired,
      ...(overlay ? { overlay } : {}),
      prune,
      dry_run: dryRun,
      ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
      ...(planHash ? { plan_hash: planHash } : {}),
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    });
  }
  return withPool(target.databaseUrl, (pool) =>
    applyConfigV1(pool, target.tenantId, desired, {
      actor: str(flags, "actor") ?? "cli",
      dryRun,
      prune,
      overlay,
      expectedRevision,
      planHash,
      idempotencyKey,
      switchRole: target.switchRole,
    }),
  );
}

export const CONFIG_CLI_USAGE = [
  "  config schema                                   Print the archway.convert.config.v1 JSON Schema",
  "  config export --tenant-id <uuid> [--config-only] Export the tenant config (--database-url or --url + CONVERT_ADMIN_TOKEN)",
  "  config validate <file> [--overlay <file>] [--partial]",
  "  config diff <file> [--overlay <file>] [--prune] (--current <file> | --tenant-id <uuid>)",
  "  config drift <file> [--overlay <file>] [--prune] --tenant-id <uuid>   Exit 0 in sync, 2 on drift",
  "  config apply <file> [--overlay <file>] [--prune] --tenant-id <uuid> [--dry-run | --confirm --expected-revision <rev> --plan-hash <hash> [--idempotency-key <key>]]",
  "  mcp [--database-url <url>] [--actor <name>]      Serve the config tools over stdio JSON-RPC (MCP)",
].join("\n");

const print = (io: ConfigCliIo, value: unknown) => io.stdout(`${JSON.stringify(value, null, 2)}\n`);

/** `archway-convert-config config <subcommand>`; exit 0 ok, 1 invalid/failed, 2 conflict or drift. */
export async function runConfigCli(argv: readonly string[], io: ConfigCliIo): Promise<number> {
  const [subcommand, ...rest] = argv;
  const { positionals, flags } = parseArgs(rest);
  try {
    switch (subcommand) {
      case "schema":
        print(io, generateConvertConfigV1JsonSchema());
        return 0;
      case "export": {
        const result = (await exportCommand(flags)) as { config: ConvertConfigDocumentV1 };
        print(io, flags.get("config-only") === true ? result.config : result);
        return 0;
      }
      case "validate": {
        const file = oneFile(positionals, "config validate <file> [--overlay <file>]");
        const result = validateConvertConfigV1(readJson(file, "config"), {
          overlay: readOverlay(flags),
          partial: flags.get("partial") === true,
        });
        print(io, result);
        return result.valid ? 0 : 1;
      }
      case "diff":
        print(io, await planCommand(oneFile(positionals, "config diff <file> ..."), flags));
        return 0;
      case "drift": {
        const plan = await planCommand(oneFile(positionals, "config drift <file> ..."), flags);
        print(io, plan);
        return plan.in_sync ? 0 : 2;
      }
      case "apply":
        print(io, await applyCommand(oneFile(positionals, "config apply <file> ..."), flags));
        return 0;
      default:
        throw new Error(`Unknown config subcommand: ${subcommand ?? "(none)"}`);
    }
  } catch (error) {
    if (error instanceof ConfigV1Error) {
      io.stderr(
        `${JSON.stringify({ error: error.code.toLowerCase(), message: error.message, ...error.details }, null, 2)}\n`,
      );
      return error.status === 409 ? 2 : 1;
    }
    if (error instanceof HttpFailure) {
      io.stderr(`${JSON.stringify({ status: error.status, body: error.body }, null, 2)}\n`);
      return error.status === 409 ? 2 : 1;
    }
    const token = process.env["CONVERT_ADMIN_TOKEN"];
    if (error instanceof Error) {
      error.message = redactSensitive(error.message, token ? [token] : []);
    }
    throw error;
  }
}

/** `archway-convert-config mcp`: serves the MCP tools on stdin/stdout until stdin closes. */
export async function runMcpCli(argv: readonly string[], io: ConfigCliIo): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  if (positionals.length > 0) throw new Error("Usage: mcp [--database-url <url>] [--actor <name>]");
  await runConvertConfigMcpStdio({
    databaseUrl: str(flags, "database-url") ?? process.env["DATABASE_URL"],
    actor: str(flags, "actor") ?? "mcp",
    switchRole: flags.get("no-switch-role") !== true,
    input: process.stdin,
    write: io.stdout,
  });
  return 0;
}
