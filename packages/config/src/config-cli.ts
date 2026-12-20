import { lstatSync, readFileSync, statSync } from "node:fs";
import pg from "pg";
import {
  ConfigV1Error,
  diffConvertConfigV1,
  generateConvertConfigV1JsonSchema,
  validateConvertConfigV1,
  type ConvertConfigDocumentV1,
} from "./envelope-v1.ts";
import type { Readable } from "node:stream";
import {
  boundedLines,
  CANONICAL_TENANT_UUID,
  MAX_MCP_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
  runConvertConfigMcpStdio,
  type JsonRpcId,
} from "./mcp.ts";
import { CONVERT_MCP_HTTP_PATH } from "./mcp-manifest.ts";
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
  "allow-all-tenants",
]);
const VALUE_FLAGS = new Set([
  "url",
  "tenant-id",
  "overlay",
  "current",
  "expected-revision",
  "plan-hash",
  "idempotency-key",
  "actor",
  "allowed-tenant-ids",
]);

/**
 * A connection string on argv is readable by every other process on the host through `/proc` or `ps`, and it is
 * kept in shell history. Both CLIs refuse it with the same sentence so the fix is unambiguous.
 */
export const DATABASE_URL_ARGV_REFUSAL =
  "Pass DATABASE_URL via environment variable, not --database-url argv";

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
    if (name === "database-url") throw new Error(DATABASE_URL_ARGV_REFUSAL);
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

/**
 * The largest user-supplied config or overlay file read from disk, in bytes. Mirrors the API's request-body limit
 * (`MAX_CONFIG_BODY_BYTES` in `apps/api`), which this package cannot import across the app boundary.
 */
export const MAX_CONFIG_BODY_BYTES = 1024 * 1024;

/**
 * Reads a path the caller named. A FIFO, device or socket would block or stream without end, and a symlink must
 * still resolve to a regular file, so both the link and its target are stat'd before a byte is read.
 */
export function readUserFile(
  path: string,
  label: string,
  maxBytes: number = MAX_CONFIG_BODY_BYTES,
): string {
  const link = lstatSync(path);
  const stat = link.isSymbolicLink() ? statSync(path) : link;
  if (!stat.isFile()) throw new Error(`The ${label} path must be a regular file: ${path}`);
  if (stat.size > maxBytes) {
    throw new Error(`The ${label} file exceeds the ${maxBytes}-byte limit: ${path}`);
  }
  return readFileSync(path, "utf8");
}

/** Loopback and unix-socket targets never leave the host, so they are exempt from the TLS requirement. */
const LOOPBACK_DB_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;
const TLS_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

/**
 * A database URL that leaves the host must negotiate TLS. `CONVERT_DATABASE_SSL_OPTIONAL=true` is an explicit
 * operator override for a trusted private network. The error never echoes the URL, which carries credentials.
 */
export function requireDatabaseTls(databaseUrl: string): string {
  if (process.env["CONVERT_DATABASE_SSL_OPTIONAL"] === "true") return databaseUrl;
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("DATABASE_URL must be an absolute postgres:// or postgresql:// URL");
  }
  const host = url.hostname;
  const unixSocket =
    host === "" ||
    host.startsWith("/") ||
    host.toLowerCase().startsWith("%2f") ||
    (url.searchParams.get("host") ?? "").startsWith("/");
  if (unixSocket || LOOPBACK_DB_HOST.test(host)) return databaseUrl;
  if (!TLS_SSL_MODES.has(url.searchParams.get("sslmode") ?? "")) {
    throw new Error(
      "DATABASE_URL must set sslmode=require, verify-ca or verify-full for a non-loopback host (or set CONVERT_DATABASE_SSL_OPTIONAL=true)",
    );
  }
  return databaseUrl;
}

function readJson(path: string, label: string): unknown {
  const text = readUserFile(path, label);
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

/** The secrets both CLIs hold in the environment, so every error path can strip them by value. */
export const secretsFromEnv = (): readonly string[] =>
  [process.env["CONVERT_ADMIN_TOKEN"], process.env["DATABASE_URL"]].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );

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
  if (url !== undefined) {
    const token = process.env["CONVERT_ADMIN_TOKEN"];
    if (!token) throw new Error("HTTP mode reads the bearer token from CONVERT_ADMIN_TOKEN");
    return { kind: "http", baseUrl: parseAdminBaseUrl(url), tenantId, token };
  }
  const resolvedDb = process.env["DATABASE_URL"];
  if (!resolvedDb) {
    throw new Error("Missing DATABASE_URL, or --url for the HTTP API");
  }
  return {
    kind: "db",
    databaseUrl: requireDatabaseTls(resolvedDb),
    tenantId,
    switchRole: flags.get("no-switch-role") !== true,
  };
}

/** A hung admin API must not hang the CLI, nor an MCP client waiting on a proxied tool call. */
const HTTP_TIMEOUT_MS = 30_000;
/** The largest admin API response body read for one command. */
export const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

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
  const origin = new URL(target.baseUrl).origin;
  let res: Response;
  try {
    res = await fetch(`${target.baseUrl}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${target.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    // Transport errors and timeouts can quote the URL or request headers; report only the origin.
    throw new Error(`HTTP request to ${origin} failed`);
  }
  let text: string;
  try {
    text = await readBoundedText(res, MAX_HTTP_RESPONSE_BYTES);
  } catch (error) {
    // Only the message reaches stdout or stderr, and it names the origin alone.
    throw new Error(
      error instanceof ResponseTooLargeError
        ? `HTTP response from ${origin} exceeds the maximum size`
        : `HTTP request to ${origin} failed`,
      { cause: error },
    );
  }
  const redacted = redactResponse(text, [target.token]);
  if (!res.ok) throw new HttpFailure(res.status, redacted);
  return redacted;
}

/**
 * Every response, success or failure, is redacted before it can reach stdout or stderr: a server that echoes the
 * bearer token back must not leak it through the CLI. The original text is parsed first (redacting raw text would
 * splice an unquoted marker into the JSON and break it); the reviver checks each number's source text as well as its
 * value, since digits past double precision or scientific notation hide the token from either alone.
 */
function redactResponse(text: string, secrets: readonly string[]): unknown {
  try {
    const parsed = JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
      typeof value === "number" && numberLeaks(value, context?.source, secrets)
        ? "[REDACTED]"
        : value,
    ) as unknown;
    return redactDeep(parsed, secrets);
  } catch {
    // Non-JSON bodies are reported as redacted text.
    return redactSensitive(text, secrets);
  }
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
  "  config export --tenant-id <uuid> [--config-only] Export the tenant config (DATABASE_URL, or --url + CONVERT_ADMIN_TOKEN)",
  "  config validate <file> [--overlay <file>] [--partial]",
  "  config diff <file> [--overlay <file>] [--prune] (--current <file> | --tenant-id <uuid>)",
  "  config drift <file> [--overlay <file>] [--prune] --tenant-id <uuid>   Exit 0 in sync, 2 on drift",
  "  config apply <file> [--overlay <file>] [--prune] --tenant-id <uuid> [--dry-run | --confirm --expected-revision <rev> --plan-hash <hash> [--idempotency-key <key>]]",
  "  mcp (--allowed-tenant-ids <csv> | --allow-all-tenants) [--actor <name>]   Serve the config tools over stdio JSON-RPC (MCP) against DATABASE_URL",
  "  mcp --url <base> (or CONVERT_URL) + CONVERT_ADMIN_TOKEN   Proxy every Convert MCP tool to <base>/v1/mcp",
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
      // Validation details quote the offending document, which can hold a connection string or a bearer token.
      const secrets = secretsFromEnv();
      io.stderr(
        `${JSON.stringify(
          redactDeep(
            { error: error.code.toLowerCase(), message: error.message, ...error.details },
            secrets,
          ),
          null,
          2,
        )}\n`,
      );
      return error.status === 409 ? 2 : 1;
    }
    if (error instanceof HttpFailure) {
      io.stderr(`${JSON.stringify({ status: error.status, body: error.body }, null, 2)}\n`);
      return error.status === 409 ? 2 : 1;
    }
    if (error instanceof Error) {
      error.message = redactSensitive(error.message, secretsFromEnv());
    }
    throw error;
  }
}

export interface McpHttpProxyOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly input: Readable | AsyncIterable<unknown>;
  readonly write: (line: string) => void;
  readonly maxLineBytes?: number | undefined;
  /** The largest HTTP response body read for one message. Defaults to `MAX_MCP_LINE_BYTES`. */
  readonly maxResponseBytes?: number | undefined;
  /**
   * Optional. The remote API pins tenants itself; when an operator also names an allowlist here, a `tools/call`
   * for any other tenant is refused locally and never leaves the host.
   */
  readonly allowedTenantIds?: readonly string[] | undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Only a valid JSON-RPC 2.0 notification goes unanswered; anything malformed still gets the remote's error. */
function classify(line: string): {
  id: JsonRpcId;
  notification: boolean;
  tenantId: string | undefined;
} {
  let message: unknown;
  try {
    message = JSON.parse(line) as unknown;
  } catch {
    return { id: null, notification: false, tenantId: undefined };
  }
  if (!isObject(message)) return { id: null, notification: false, tenantId: undefined };
  const notification =
    message["jsonrpc"] === "2.0" &&
    typeof message["method"] === "string" &&
    message["method"].length > 0 &&
    !Object.hasOwn(message, "id");
  const id = message["id"];
  const params = message["params"];
  const args = isObject(params) ? params["arguments"] : undefined;
  const tenantId =
    message["method"] === "tools/call" && isObject(args) && typeof args["tenant_id"] === "string"
      ? args["tenant_id"].toLowerCase()
      : undefined;
  return {
    id: typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? id : null,
    notification,
    tenantId,
  };
}

class ResponseTooLargeError extends Error {}

/** Reads a response body without ever buffering more than `maxBytes` of UTF-8. */
async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError();
  }
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Forwards each newline-delimited JSON-RPC message on `input` to the remote Streamable HTTP endpoint, in order, and
 * writes the redacted reply. Redirects are refused, response bodies are bounded, and a transport failure on one
 * message is reported for that message (by origin only) without stopping the loop.
 */
export async function runConvertMcpHttpProxy(options: McpHttpProxyOptions): Promise<void> {
  const endpoint = `${options.baseUrl}${CONVERT_MCP_HTTP_PATH}`;
  const origin = new URL(options.baseUrl).origin;
  const secrets = [options.token];
  const maxResponseBytes = options.maxResponseBytes ?? MAX_MCP_LINE_BYTES;
  const allowed =
    options.allowedTenantIds === undefined
      ? undefined
      : new Set(options.allowedTenantIds.map((id) => id.toLowerCase()));
  const send = (value: unknown) => options.write(`${JSON.stringify(value)}\n`);
  const fail = (id: JsonRpcId, code: number, message: string, data?: unknown) =>
    send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  for await (const item of boundedLines(options.input, options.maxLineBytes)) {
    if ("oversized" in item) {
      fail(null, -32600, "request line exceeds the maximum size");
      continue;
    }
    if (item.line.trim() === "") continue;
    const { id, notification, tenantId } = classify(item.line);
    if (allowed !== undefined && tenantId !== undefined && !allowed.has(tenantId)) {
      if (!notification) fail(id, -32003, "forbidden_tenant");
      continue;
    }
    let status: number;
    let text: string;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        },
        body: item.line,
      });
      status = res.status;
      text = await readBoundedText(res, maxResponseBytes);
    } catch (error) {
      if (!notification) {
        fail(
          id,
          -32603,
          error instanceof ResponseTooLargeError
            ? `MCP response from ${origin} exceeds the maximum size`
            : `MCP request to ${origin} failed`,
        );
      }
      continue;
    }
    // JSON-RPC 2.0: a valid notification never gets a response, whatever the remote replied.
    if (status === 202 || notification) continue;
    const body = redactResponse(text, secrets);
    if (isObject(body) && body["jsonrpc"] === "2.0") send(body);
    else fail(id, -32603, `MCP server responded with HTTP ${status}`, body);
  }
}

/**
 * `archway-convert-config mcp`: serves the MCP tools on stdin/stdout until stdin closes. With `--url` (or
 * `CONVERT_URL`) and `CONVERT_ADMIN_TOKEN` it proxies every tool to the remote server; otherwise it serves the config
 * tools directly against `DATABASE_URL`.
 */
export async function runMcpCli(argv: readonly string[], io: ConfigCliIo): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const usage =
    "Usage: mcp (--allowed-tenant-ids <csv> | --allow-all-tenants) [--actor <name>] | mcp --url <base>";
  if (positionals.length > 0) throw new Error(usage);
  const allowedTenantIds = parseAllowedTenantIds(flags);
  const url = str(flags, "url") ?? process.env["CONVERT_URL"];
  if (url !== undefined) {
    const token = process.env["CONVERT_ADMIN_TOKEN"];
    if (!token) throw new Error("Remote MCP reads the bearer token from CONVERT_ADMIN_TOKEN");
    await runConvertMcpHttpProxy({
      baseUrl: parseAdminBaseUrl(url),
      token,
      input: process.stdin,
      write: io.stdout,
      // The remote API pins tenants against the admin principal. An allowlist is therefore optional here, but
      // when an operator gives one it is also enforced locally, before a request leaves the host.
      ...(allowedTenantIds === undefined || allowedTenantIds === "all" ? {} : { allowedTenantIds }),
    });
    return 0;
  }
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) throw new Error("Direct-database MCP needs DATABASE_URL, or --url for the API");
  if (allowedTenantIds === undefined) {
    throw new Error(
      "Direct-database MCP needs --allowed-tenant-ids <csv> (or CONVERT_ALLOWED_TENANT_IDS), or --allow-all-tenants to opt in to every tenant",
    );
  }
  await runConvertConfigMcpStdio({
    databaseUrl: requireDatabaseTls(databaseUrl),
    actor: str(flags, "actor") ?? "mcp",
    switchRole: flags.get("no-switch-role") !== true,
    allowedTenantIds,
    input: process.stdin,
    write: io.stdout,
  });
  return 0;
}

/**
 * The operator's tenant allowlist: a CSV flag, `CONVERT_ALLOWED_TENANT_IDS`, or the explicit `--allow-all-tenants`
 * opt-in. `undefined` means none was given, which the direct-database mode refuses. Entries are checked here so a
 * typo fails at startup rather than on the first tool call.
 */
function parseAllowedTenantIds(flags: Flags): readonly string[] | "all" | undefined {
  const raw = str(flags, "allowed-tenant-ids") ?? process.env["CONVERT_ALLOWED_TENANT_IDS"];
  const allowAll = flags.get("allow-all-tenants") === true;
  if (allowAll && raw !== undefined) {
    throw new Error("Use either --allowed-tenant-ids or --allow-all-tenants, not both");
  }
  if (allowAll) return "all";
  if (raw === undefined) return undefined;
  const ids = raw
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  if (ids.length === 0 || !ids.every((id) => CANONICAL_TENANT_UUID.test(id))) {
    throw new Error("Every allowed tenant id must be a canonical UUID");
  }
  return ids;
}
