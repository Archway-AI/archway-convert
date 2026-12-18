import { CONVERT_CONFIG_SCHEMA_ID, CONVERT_CONFIG_SCHEMA_URI } from "./envelope-v1.ts";

export const CONVERT_MCP_SERVER_NAME = "archway-convert";
export const CONVERT_MCP_SERVER_VERSION = "0.1.0";
export const CONVERT_CONFIG_SCHEMA_RESOURCE_URI = "archway://convert/config/schema";

const tenantId = {
  type: "string",
  format: "uuid",
  description: "Tenant to read or change.",
} as const;
const config = {
  type: "object",
  description: `An ${CONVERT_CONFIG_SCHEMA_ID} document (resources may be partial) or a legacy convert-profile.json.`,
} as const;
const overlay = {
  type: "object",
  description: "Optional JSON Merge Patch applied to `config` before validation.",
} as const;
const prune = {
  type: "boolean",
  default: false,
  description: "Delete current keys that a specified section omits.",
} as const;

export const CONVERT_CONFIG_MCP_TOOLS = [
  {
    name: "convert_config_export",
    description: `Export a tenant's config as ${CONVERT_CONFIG_SCHEMA_ID} with its revision and content_sha256.`,
    inputSchema: {
      type: "object",
      properties: { tenant_id: tenantId },
      required: ["tenant_id"],
      additionalProperties: false,
    },
  },
  {
    name: "convert_config_validate",
    description: "Validate a config document (and optional overlay) without touching any tenant.",
    inputSchema: {
      type: "object",
      properties: { config, overlay, partial: { type: "boolean", default: false } },
      required: ["config"],
      additionalProperties: false,
    },
  },
  {
    name: "convert_config_diff",
    description: "Plan the changes a config would make to a tenant. Read-only.",
    inputSchema: {
      type: "object",
      properties: { tenant_id: tenantId, config, overlay, prune },
      required: ["tenant_id", "config"],
      additionalProperties: false,
    },
  },
  {
    name: "convert_config_apply",
    description:
      "Apply a config to a tenant. Dry-run by default. A live apply needs dry_run: false, confirm: true, and the expected_revision, plan_hash and idempotency_key of the reviewed plan.",
    inputSchema: {
      type: "object",
      properties: {
        tenant_id: tenantId,
        config,
        overlay,
        prune,
        dry_run: { type: "boolean", default: true },
        confirm: { type: "boolean", default: false },
        expected_revision: { type: "string", pattern: "^cfg_[0-9a-f]{16}$" },
        plan_hash: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        idempotency_key: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["tenant_id", "config"],
      additionalProperties: false,
    },
  },
] as const;

/** The public discovery document served at `GET /mcp/manifest`. */
export function convertConfigMcpManifest(): Record<string, unknown> {
  return {
    schema: "archway.mcp.v1",
    server: {
      name: CONVERT_MCP_SERVER_NAME,
      version: CONVERT_MCP_SERVER_VERSION,
      transports: [{ type: "stdio", command: "archway-convert-config", args: ["mcp"] }],
    },
    configSchema: CONVERT_CONFIG_SCHEMA_ID,
    configSchemaUri: CONVERT_CONFIG_SCHEMA_URI,
    endpoints: {
      schema: { method: "GET", path: "/v1/config/schema.json", auth: "none" },
      export: { method: "GET", path: "/v1/config/export", auth: "bearer", query: { format: "v1" } },
      validate: { method: "POST", path: "/v1/config/validate", auth: "bearer" },
      diff: { method: "POST", path: "/v1/config/diff", auth: "bearer" },
      apply: { method: "POST", path: "/v1/config/apply", auth: "bearer" },
    },
    resources: [
      {
        uri: CONVERT_CONFIG_SCHEMA_RESOURCE_URI,
        name: `${CONVERT_CONFIG_SCHEMA_ID} JSON Schema`,
        mimeType: "application/schema+json",
      },
    ],
    tools: CONVERT_CONFIG_MCP_TOOLS,
  };
}
