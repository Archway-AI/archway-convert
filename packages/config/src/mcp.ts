import type { Readable } from "node:stream";
import pg from "pg";
import { z } from "zod";
import {
  coerceStructuredToolArgs,
  inspectConfigPlanPageAstTransitions,
  PAGE_AST_LOCK_VIOLATION_MESSAGE,
  type ExpectedStructuredKind,
} from "./block-ast.ts";
import {
  ConfigV1Error,
  generateConvertConfigV1JsonSchema,
  validateConvertConfigV1,
} from "./envelope-v1.ts";
import {
  CONVERT_CONFIG_MCP_TOOLS,
  CONVERT_CONFIG_SCHEMA_RESOURCE_URI,
  CONVERT_MCP_SERVER_NAME,
  CONVERT_MCP_SERVER_VERSION,
} from "./mcp-manifest.ts";
import { scanForSecretsOrPii } from "./schema.ts";
import { applyConfigV1, diffConfigV1, exportConfigV1 } from "./service-v1.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
/** The largest stdio JSON-RPC line accepted, in bytes (excluding the newline). */
export const MAX_MCP_LINE_BYTES = 1024 * 1024;

export type JsonRpcId = string | number | null;
export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface ConvertConfigMcpOptions {
  /** Opened lazily on the first tenant tool call. */
  readonly databaseUrl?: string | undefined;
  readonly actor: string;
  readonly switchRole?: boolean | undefined;
  /**
   * The tenants this server may touch. Required, and never defaulted: this server holds a direct database
   * connection, so a missing or empty allowlist is a configuration error rather than a wildcard. `"all"` is the
   * explicit operator opt-in to every tenant in the database.
   */
  readonly allowedTenantIds: readonly string[] | "all";
}

export const CANONICAL_TENANT_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createTenantAuthorizer(
  allowedTenantIds: ConvertConfigMcpOptions["allowedTenantIds"],
): (tenantId: string) => string {
  if (allowedTenantIds === "all") return (tenantId) => tenantId.toLowerCase();
  if (
    !Array.isArray(allowedTenantIds) ||
    allowedTenantIds.length === 0 ||
    !allowedTenantIds.every((id) => typeof id === "string" && CANONICAL_TENANT_UUID.test(id))
  ) {
    throw new Error('allowedTenantIds must be "all" or a non-empty list of canonical UUIDs');
  }
  const allowed = new Set(allowedTenantIds.map((id) => id.toLowerCase()));
  return (tenantId) => {
    const canonical = tenantId.toLowerCase();
    if (!allowed.has(canonical)) {
      throw new ToolRefusal(
        "forbidden_tenant",
        "tenant_id is outside this server's allowed tenants",
      );
    }
    return canonical;
  };
}

const PROTOTYPE_KEYS = ["__proto__", "constructor", "prototype"] as const;

/**
 * `z.record` silently drops an own `__proto__` key, so an overlay carrying one would be accepted with the key
 * quietly removed. This guard keeps the value intact and fails validation closed instead.
 */
const JsonObject = z.custom<Record<string, unknown>>(
  (value) => isPlainObject(value) && !PROTOTYPE_KEYS.some((key) => Object.hasOwn(value, key)),
  "overlay must be a plain JSON object without __proto__, constructor or prototype keys",
);

const TenantId = z.uuid();
const ToolArgs = {
  convert_config_export: z.strictObject({ tenant_id: TenantId }),
  convert_config_validate: z.strictObject({
    config: z.unknown(),
    overlay: JsonObject.optional(),
    partial: z.boolean().optional(),
  }),
  convert_config_diff: z.strictObject({
    tenant_id: TenantId,
    config: z.unknown(),
    overlay: JsonObject.optional(),
    prune: z.boolean().optional(),
  }),
  convert_config_apply: z.strictObject({
    tenant_id: TenantId,
    config: z.unknown(),
    overlay: JsonObject.optional(),
    prune: z.boolean().optional(),
    dry_run: z.boolean().optional(),
    confirm: z.boolean().optional(),
    expected_revision: z.string().optional(),
    plan_hash: z.string().optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  }),
} as const;
type ToolName = keyof typeof ToolArgs;

class ToolRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const toolResult = (value: unknown, isError: boolean) => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
  isError,
});

const isToolName = (name: unknown): name is ToolName =>
  typeof name === "string" && Object.hasOwn(ToolArgs, name);

const refusalBody = (body: Record<string, unknown>): Record<string, unknown> =>
  scanForSecretsOrPii(body).length > 0 ? { error: "tool_error" } : body;

/** A JSON-RPC 2.0 handler for the config MCP tools. Returns `null` for notifications. */
export function createConvertConfigMcpHandler(options: ConvertConfigMcpOptions): {
  handle(message: unknown): Promise<JsonRpcResponse | null>;
  close(): Promise<void>;
} {
  const authorizeTenant = createTenantAuthorizer(options.allowedTenantIds);
  let pool: pg.Pool | undefined;
  const db = (): pg.Pool => {
    if (!options.databaseUrl) {
      throw new ToolRefusal("database_unconfigured", "Set DATABASE_URL in the environment");
    }
    pool ??= new pg.Pool({ connectionString: options.databaseUrl, max: 2 });
    return pool;
  };
  const tx = options.switchRole === undefined ? {} : { switchRole: options.switchRole };

  async function callTool(name: ToolName, rawArgs: unknown): Promise<unknown> {
    const rawRecord = rawArgs ?? {};
    if (!isPlainObject(rawRecord)) {
      throw new ToolRefusal("invalid_arguments", "invalid tool arguments", {
        issues: ["$: tool arguments must be a plain object"],
      });
    }
    // Authorize tenant BEFORE coercing or parsing non-tenant arguments.
    let authorizedTenantId: string | undefined;
    if (name !== "convert_config_validate") {
      const tenant = TenantId.safeParse(rawRecord["tenant_id"]);
      if (!tenant.success) {
        throw new ToolRefusal("invalid_arguments", "invalid tool arguments", {
          issues: ["tenant_id: Invalid UUID"],
        });
      }
      authorizedTenantId = authorizeTenant(tenant.data);
    }
    const structuredKinds: Readonly<Record<string, ExpectedStructuredKind>> =
      name === "convert_config_export" ? {} : { config: "object", overlay: "object" };
    let effectiveArgs: Record<string, unknown> = rawRecord;
    if (Object.keys(structuredKinds).length > 0) {
      const coerced = coerceStructuredToolArgs(rawRecord, structuredKinds);
      if (!coerced.ok) {
        throw new ToolRefusal("invalid_arguments", "invalid tool arguments", {
          issues: [...coerced.issues],
        });
      }
      effectiveArgs = coerced.value;
    }
    const parsed = ToolArgs[name].safeParse(effectiveArgs);
    if (!parsed.success) {
      throw new ToolRefusal("invalid_arguments", "invalid tool arguments", {
        issues: parsed.error.issues.map((i) => `${i.path.join(".") || "$"}: ${i.message}`),
      });
    }
    switch (name) {
      case "convert_config_export": {
        return exportConfigV1(db(), authorizedTenantId!, tx);
      }
      case "convert_config_validate": {
        const args = parsed.data as z.infer<(typeof ToolArgs)["convert_config_validate"]>;
        return validateConvertConfigV1(args.config, {
          overlay: args.overlay ?? null,
          partial: args.partial === true,
        });
      }
      case "convert_config_diff": {
        const args = parsed.data as z.infer<(typeof ToolArgs)["convert_config_diff"]>;
        const plan = await diffConfigV1(db(), authorizedTenantId!, args.config, {
          overlay: args.overlay ?? null,
          prune: args.prune === true,
          ...tx,
        });
        const astCheck = inspectConfigPlanPageAstTransitions(plan, authorizedTenantId!);
        if (!astCheck.touchedPageAst) return plan;
        return {
          ...plan,
          page_ast_validation: {
            valid: astCheck.valid,
            blocking: astCheck.blocking,
            lockViolations: astCheck.lockViolations,
            lintIssues: astCheck.lintIssues,
          },
        };
      }
      case "convert_config_apply": {
        const args = parsed.data as z.infer<(typeof ToolArgs)["convert_config_apply"]>;
        const dryRun = args.dry_run ?? true;
        if (
          !dryRun &&
          (args.confirm !== true ||
            !args.expected_revision ||
            !args.plan_hash ||
            !args.idempotency_key)
        ) {
          throw new ToolRefusal(
            "confirmation_required",
            "a live apply needs dry_run: false, confirm: true, expected_revision, plan_hash and idempotency_key",
          );
        }
        // Agent MCP config applies enforce pageAst locks and preflight lint inside the transaction;
        // human operators can still edit locked nodes via human-authenticated REST/CLI config apply.
        return applyConfigV1(db(), authorizedTenantId!, args.config, {
          actor: options.actor,
          dryRun,
          prune: args.prune === true,
          overlay: args.overlay ?? null,
          expectedRevision: args.expected_revision,
          planHash: args.plan_hash,
          idempotencyKey: args.idempotency_key,
          validatePlan: (plan) => {
            const astCheck = inspectConfigPlanPageAstTransitions(plan, authorizedTenantId!);
            if (astCheck.lockViolations.length > 0) {
              throw new ToolRefusal("page_ast_lock_violation", PAGE_AST_LOCK_VIOLATION_MESSAGE, {
                violations: astCheck.lockViolations,
                ...(astCheck.lintIssues.length > 0 ? { lintIssues: astCheck.lintIssues } : {}),
              });
            }
            if (!astCheck.valid) {
              throw new ToolRefusal(
                "page_ast_lint_failed",
                "pageAst failed preflight lint checks",
                { issues: astCheck.lintIssues },
              );
            }
          },
          ...tx,
        });
      }
    }
  }

  async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: CONVERT_MCP_SERVER_NAME, version: CONVERT_MCP_SERVER_VERSION },
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: CONVERT_CONFIG_MCP_TOOLS };
      case "resources/list":
        return {
          resources: [
            {
              uri: CONVERT_CONFIG_SCHEMA_RESOURCE_URI,
              name: "archway.convert.config.v1 JSON Schema",
              mimeType: "application/schema+json",
            },
          ],
        };
      case "resources/read":
        if (params["uri"] !== CONVERT_CONFIG_SCHEMA_RESOURCE_URI) {
          throw new RpcError(-32602, "unknown resource");
        }
        return {
          contents: [
            {
              uri: CONVERT_CONFIG_SCHEMA_RESOURCE_URI,
              mimeType: "application/schema+json",
              text: JSON.stringify(generateConvertConfigV1JsonSchema()),
            },
          ],
        };
      case "tools/call": {
        const name = params["name"];
        if (!isToolName(name)) throw new RpcError(-32602, "unknown tool");
        try {
          const value = await callTool(name, params["arguments"]);
          if (scanForSecretsOrPii(value).length > 0) {
            return toolResult({ error: "unsafe_tool_output" }, true);
          }
          return toolResult(value, false);
        } catch (error) {
          if (error instanceof ConfigV1Error) {
            return toolResult(
              refusalBody({
                error: error.code.toLowerCase(),
                message: error.message,
                ...error.details,
              }),
              true,
            );
          }
          if (error instanceof ToolRefusal) {
            return toolResult(
              refusalBody({ error: error.code, message: error.message, ...error.details }),
              true,
            );
          }
          // Never echo internal errors: they can quote SQL, hosts, or connection strings.
          return toolResult({ error: "internal_error" }, true);
        }
      }
      default:
        throw new RpcError(-32601, "method not found");
    }
  }

  return {
    async handle(message) {
      const request = parseJsonRpcRequest(message);
      if (!request.ok) {
        if (!request.hasId) return null;
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: { code: request.code, message: request.message },
        };
      }
      if (!request.hasId) return null;
      const id = request.id;
      try {
        return { jsonrpc: "2.0", id, result: await dispatch(request.method, request.params) };
      } catch (error) {
        if (error instanceof RpcError) {
          return { jsonrpc: "2.0", id, error: { code: error.code, message: error.message } };
        }
        return { jsonrpc: "2.0", id, error: { code: -32603, message: "internal error" } };
      }
    },
    async close() {
      await pool?.end();
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** MCP 2025-06-18: a request `id` is a string or a finite number, never `null`. */
const isValidId = (id: unknown): id is string | number =>
  typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

export type ParsedJsonRpcRequest =
  | {
      readonly ok: true;
      readonly hasId: boolean;
      readonly id: JsonRpcId;
      readonly method: string;
      readonly params: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      /** Whether the message was a notification, which is never answered. */
      readonly hasId: boolean;
      readonly id: JsonRpcId;
      readonly code: -32600 | -32602;
      readonly message: string;
    };

/**
 * Strictly validates the JSON-RPC 2.0 envelope before anything is classified or dispatched. Only a well-formed
 * message without `id` is a notification. `params`, and `arguments` on `tools/call`, must be plain objects.
 */
export function parseJsonRpcRequest(message: unknown): ParsedJsonRpcRequest {
  const invalid = {
    ok: false,
    hasId: true,
    id: null,
    code: -32600,
    message: "invalid request",
  } as const;
  if (!isPlainObject(message)) return invalid;
  if (message["jsonrpc"] !== "2.0") return invalid;
  const method = message["method"];
  if (typeof method !== "string" || method.length === 0) return invalid;
  const hasId = Object.hasOwn(message, "id");
  if (hasId && !isValidId(message["id"])) return invalid;
  const id = hasId ? (message["id"] as string | number) : null;
  const invalidParams = (text: string) =>
    ({ ok: false, hasId, id, code: -32602, message: text }) as const;
  const params = message["params"];
  if (params !== undefined && !isPlainObject(params)) {
    return invalidParams("params must be an object");
  }
  if (
    method === "tools/call" &&
    params !== undefined &&
    Object.hasOwn(params, "arguments") &&
    !isPlainObject(params["arguments"])
  ) {
    return invalidParams("tool arguments must be an object");
  }
  return { ok: true, hasId, id, method, params: params ?? {} };
}

type StdioLine = { readonly line: string } | { readonly oversized: true };

/**
 * Splits `input` on `\n` without ever buffering more than `maxBytes` of one line. An oversized line is reported
 * once and its remainder discarded up to the next newline.
 */
export async function* boundedLines(
  input: AsyncIterable<unknown>,
  maxBytes: number = MAX_MCP_LINE_BYTES,
): AsyncGenerator<StdioLine> {
  let parts: Buffer[] = [];
  let size = 0;
  let discarding = false;
  const take = (): string => {
    const text = Buffer.concat(parts).toString("utf8");
    return text.endsWith("\r") ? text.slice(0, -1) : text;
  };
  for await (const chunk of input) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    let start = 0;
    while (start < buf.length) {
      const newline = buf.indexOf(0x0a, start);
      const end = newline === -1 ? buf.length : newline;
      if (!discarding) {
        const piece = buf.subarray(start, end);
        if (size + piece.length > maxBytes) {
          discarding = true;
          parts = [];
          size = 0;
          yield { oversized: true };
        } else if (piece.length > 0) {
          parts.push(piece);
          size += piece.length;
        }
      }
      if (newline === -1) break;
      if (!discarding) yield { line: take() };
      parts = [];
      size = 0;
      discarding = false;
      start = newline + 1;
    }
  }
  if (!discarding && size > 0) yield { line: take() };
}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Serves newline-delimited JSON-RPC 2.0 on `input` until it closes, answering requests in order. */
export async function runConvertConfigMcpStdio(
  options: ConvertConfigMcpOptions & {
    readonly input: Readable;
    readonly write: (line: string) => void;
    /** Defaults to `MAX_MCP_LINE_BYTES`. */
    readonly maxLineBytes?: number | undefined;
  },
): Promise<void> {
  const handler = createConvertConfigMcpHandler(options);
  const send = (response: JsonRpcResponse) => options.write(`${JSON.stringify(response)}\n`);
  try {
    for await (const item of boundedLines(options.input, options.maxLineBytes)) {
      if ("oversized" in item) {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "request line exceeds the maximum size" },
        });
        continue;
      }
      if (item.line.trim() === "") continue;
      let message: unknown;
      try {
        message = JSON.parse(item.line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        continue;
      }
      const response = await handler.handle(message);
      if (response) send(response);
    }
  } finally {
    await handler.close();
  }
}
