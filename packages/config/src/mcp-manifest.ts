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

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const GOVERNED_WRITE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const ONE_WAY_WRITE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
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
    annotations: READ_ONLY,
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
    annotations: READ_ONLY,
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
    annotations: READ_ONLY,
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
    annotations: GOVERNED_WRITE,
  },
] as const;

const key = { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,127}$" } as const;
const days = { type: "integer", minimum: 1, maximum: 365, default: 30 } as const;
const subjectToken = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  description: "Opaque visitor or cart token used only to compute a read-only bucket assignment.",
} as const;
const object = (description: string) => ({ type: "object", description }) as const;
const approvalToken = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  description:
    "Single-use approval token minted by a different person for exactly this tenant and change. Required when the caller is an agent principal; an agent can never approve its own write.",
} as const;
const tenantTool = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  type: "object",
  properties: { tenant_id: tenantId, ...properties },
  required: ["tenant_id", ...required],
  additionalProperties: false,
});

/** Read-only tools beyond config v1, plus the one governed experiment write. Arguments are snake_case. */
export const CONVERT_GROWTH_MCP_TOOLS = [
  {
    name: "convert_trace_offer",
    description:
      "Explain an offer decision step by step: every rule, condition, dropped candidate and attribute-binding drop, plus optional block and experiment visibility. Exactly one of ruleset_id (stored) or ruleset (draft). Never records exposures.",
    inputSchema: tenantTool(
      {
        ruleset_id: key,
        ruleset: object("Inline draft ruleset validated like a stored one."),
        context: object(
          "Synthetic evaluation context (cart, customer, utm, ...). Omit catalog to hydrate it from the host.",
        ),
        block_key: key,
        subject_token: subjectToken,
      },
      ["context"],
    ),
    annotations: READ_ONLY,
  },
  {
    name: "convert_trace_promo",
    description:
      "Explain whether each promo placement would show, mirroring the storefront promo projection. Never records exposures.",
    inputSchema: tenantTool({
      promo_key: key,
      kind: { type: "string", enum: ["promo_bar", "promo_overlay"] },
      subject_token: subjectToken,
    }),
    annotations: READ_ONLY,
  },
  {
    name: "convert_analytics_overview",
    description:
      "Experiment lift, significance, guardrail decisions and survey totals over a trailing window.",
    inputSchema: tenantTool({ days }),
    annotations: READ_ONLY,
  },
  {
    name: "convert_surveys_summary",
    description: "Per-survey impressions, responses, option shares, NPS and attributed revenue.",
    inputSchema: tenantTool({ days }),
    annotations: READ_ONLY,
  },
  {
    name: "convert_copurchase_opportunities",
    description:
      "Highest-lift co-purchase pairs for cross-sell discovery, ordered by lift, confidence and co-occurrence.",
    inputSchema: tenantTool({
      source_product_id: { type: "string", minLength: 1, maxLength: 256 },
      min_confidence: { type: "number", minimum: 0, maximum: 1 },
      min_support: { type: "number", minimum: 0, maximum: 1 },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
    }),
    annotations: READ_ONLY,
  },
  {
    name: "convert_experiment_sample_size",
    description:
      "Exposures needed per arm for a conversion-rate test. Give exactly one of mde_relative or mde_absolute.",
    inputSchema: tenantTool(
      {
        baseline_rate: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
        mde_relative: { type: "number", exclusiveMinimum: 0 },
        mde_absolute: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
        alpha: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
        power: { type: "number", exclusiveMinimum: 0.5, exclusiveMaximum: 1 },
        control_weight: { type: "number", exclusiveMinimum: 0 },
        treatment_weight: { type: "number", exclusiveMinimum: 0 },
        daily_traffic: { type: "integer", minimum: 1 },
      },
      ["baseline_rate"],
    ),
    annotations: READ_ONLY,
  },
  {
    name: "convert_experiment_promote_plan",
    description:
      "Check 30-day promotion guardrails, Bayesian win probability and sample ratio mismatch without writing.",
    inputSchema: tenantTool({ experiment_key: key, winner_variant_key: key }, ["experiment_key"]),
    annotations: READ_ONLY,
  },
  {
    name: "convert_draft_bundle",
    description:
      "Draft a cart, checkout or post-purchase bundle block and return the planned config change. Never writes.",
    inputSchema: tenantTool(
      {
        block_key: key,
        surface: { type: "string", enum: ["cart", "checkout", "post_purchase"] },
        slot: key,
        heading: { type: "string", minLength: 1, maxLength: 120 },
        cta_label: { type: "string", minLength: 1, maxLength: 40 },
        bundle_type: { type: "string", enum: ["quantity_break", "lines_merge", "line_expand"] },
        quantity_break_tiers: { type: "array", items: { type: "object" } },
        cart_transform_bundle: object("Cart transform bundle definition."),
        currency_code: {
          type: "string",
          pattern: "^[A-Z]{3}$",
          description:
            "ISO 4217 currency of the bundle's minor-unit prices. Required for fixed prices.",
        },
        ruleset_key: key,
        variant_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 24 },
        attribute_binding: object("Attribute binding policy for the offered lines."),
      },
      ["block_key", "surface", "slot", "heading", "bundle_type"],
    ),
    annotations: READ_ONLY,
  },
  {
    name: "convert_draft_experiment",
    description:
      "Draft an experiment with a sample-size estimate and return the planned config change. Never writes.",
    inputSchema: tenantTool(
      {
        experiment_key: key,
        name: { type: "string", minLength: 1 },
        surface: { type: "string" },
        slot: key,
        variants: { type: "array", items: { type: "object" } },
        guardrails: object("Promotion guardrails."),
        sample_size: object(
          "Sample-size options in camelCase: baselineRate plus exactly one of mdeRelative or mdeAbsolute.",
        ),
      },
      ["experiment_key", "name", "surface", "slot", "sample_size"],
    ),
    annotations: READ_ONLY,
  },
  {
    name: "convert_experiment_promote_winner",
    description:
      "Conclude a running experiment with a winner after live guardrail checks. Requires confirm: true and expected_revision, or expected_version / expected_digest. Guardrails are never bypassed.",
    inputSchema: tenantTool(
      {
        experiment_key: key,
        winner_variant_key: key,
        confirm: { type: "boolean", default: false },
        expected_revision: { type: "string", pattern: "^cfg_[0-9a-f]{16}$" },
        expected_version: { type: "integer", minimum: 0 },
        expected_digest: { type: "string", minLength: 1 },
        approval_token: approvalToken,
      },
      ["experiment_key", "winner_variant_key", "confirm"],
    ),
    annotations: ONE_WAY_WRITE,
  },
] as const;

/** Block AST page-building, surgical patching, and live skills tools. */
export const CONVERT_PAGE_AST_MCP_TOOLS = [
  {
    name: "convert_page_manifest_get",
    description:
      "Returns the tenant's active Convert archway-component-manifest/1 (Tier 1 CRO presets, Tier 2 primitives, slots, variants, props schemas, and Brand Kit tokens).",
    inputSchema: tenantTool({ page_key: key }),
    annotations: READ_ONLY,
  },
  {
    name: "convert_page_document_get",
    description:
      "Returns a landing page's inline archway-page-block/1 AST, config revision, offerBindings, brandKit, and lock summary for page_key.",
    inputSchema: tenantTool({ page_key: key }, ["page_key"]),
    annotations: READ_ONLY,
  },
  {
    name: "convert_page_patch_dry_run",
    description:
      "Applies an archway-ast-patch/1 request in memory against expected_revision, runs preflight lint (schema, locks, WCAG 2.1 contrast, showIf, single H1, alt text, safe URLs, secrets/PII, budgets) and HTML rendering, and returns diff, lintIssues, planHash, and previewHtmlBytes without writing.",
    inputSchema: tenantTool(
      {
        page_key: key,
        expected_revision: {
          type: "string",
          pattern: "^cfg_[0-9a-f]{16}$",
          description: "Optional current config revision to check before planning.",
        },
        patch: object(
          "An archway-ast-patch/1 request object (or single-level JSON string) with schemaVersion and ops.",
        ),
      },
      ["page_key", "patch"],
    ),
    annotations: READ_ONLY,
  },
  {
    name: "convert_page_patch_apply",
    description:
      "Applies a preflight-validated archway-ast-patch/1 patch to a landing page through governed config apply. Requires confirm: true, expected_revision, plan_hash from dry-run, idempotency_key, and approval_token for agent principals.",
    inputSchema: tenantTool(
      {
        page_key: key,
        patch: object(
          "An archway-ast-patch/1 request object (or single-level JSON string) with schemaVersion and ops.",
        ),
        confirm: { type: "boolean", default: false },
        expected_revision: { type: "string", pattern: "^cfg_[0-9a-f]{16}$" },
        plan_hash: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        idempotency_key: { type: "string", minLength: 1, maxLength: 128 },
        approval_token: approvalToken,
      },
      ["page_key", "patch", "confirm", "expected_revision", "plan_hash", "idempotency_key"],
    ),
    annotations: GOVERNED_WRITE,
  },
  {
    name: "convert_brand_kit_update",
    description:
      "Updates a landing page's archway-brand-kit/1 Brand Kit or resets it to null (auto-match store theme CSS). Enforces optimistic CAS expected_revision, WCAG 2.1 AA >= 4.5:1 contrast, and merchant CRO lock policies.",
    inputSchema: tenantTool(
      {
        page_key: key,
        expected_revision: {
          type: "string",
          pattern: "^cfg_[0-9a-f]{16}$",
          description: "Current config revision (cfg_<16 lowercase hex>) for optimistic CAS.",
        },
        brand_kit: {
          type: ["object", "null"],
          description:
            'An archway-brand-kit/1 object with mode "custom" (or omitted) to customize theme tokens, or null to reset to auto-match store theme CSS. Do not pass mode "auto_theme"; pass null instead.',
        },
        idempotency_key: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional idempotency key for safe retries.",
        },
        approval_token: approvalToken,
      },
      ["page_key", "expected_revision", "brand_kit"],
    ),
    annotations: GOVERNED_WRITE,
  },
  {
    name: "convert_skills_get",
    description:
      "Lists available Convert page-building and Block AST patching skills when name is omitted, or fetches the live embedded SKILL.md for the named skill. Does not require tenant_id.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z][a-z0-9_-]{0,63}$",
          description: "Optional skill name. Omit to list all available skills.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
] as const;

/** Every tool the remote `POST /v1/mcp` server exposes. `CONVERT_CONFIG_MCP_TOOLS` stays the stdio direct-DB subset. */
export const CONVERT_MCP_TOOLS = [
  ...CONVERT_CONFIG_MCP_TOOLS.map((tool) =>
    tool.name === "convert_config_apply"
      ? {
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            properties: { ...tool.inputSchema.properties, approval_token: approvalToken },
          },
        }
      : tool,
  ),
  ...CONVERT_GROWTH_MCP_TOOLS,
  ...CONVERT_PAGE_AST_MCP_TOOLS,
] as const;

export type ConvertMcpToolName = (typeof CONVERT_MCP_TOOLS)[number]["name"];

export const CONVERT_MCP_HTTP_PATH = "/v1/mcp";

/** The public discovery document served at `GET /mcp/manifest`. */
export function convertConfigMcpManifest(): Record<string, unknown> {
  return {
    schema: "archway.mcp.v1",
    server: {
      name: CONVERT_MCP_SERVER_NAME,
      version: CONVERT_MCP_SERVER_VERSION,
      transports: [
        { type: "streamable-http", path: CONVERT_MCP_HTTP_PATH, auth: "bearer" },
        { type: "stdio", command: "archway-convert-config", args: ["mcp"] },
      ],
    },
    configSchema: CONVERT_CONFIG_SCHEMA_ID,
    configSchemaUri: CONVERT_CONFIG_SCHEMA_URI,
    endpoints: {
      schema: { method: "GET", path: "/v1/config/schema.json", auth: "none" },
      export: { method: "GET", path: "/v1/config/export", auth: "bearer", query: { format: "v1" } },
      validate: { method: "POST", path: "/v1/config/validate", auth: "bearer" },
      diff: { method: "POST", path: "/v1/config/diff", auth: "bearer" },
      apply: { method: "POST", path: "/v1/config/apply", auth: "bearer" },
      mcp: { method: "POST", path: CONVERT_MCP_HTTP_PATH, auth: "bearer" },
      traceOffer: { method: "POST", path: "/v1/debug/trace-offer", auth: "bearer" },
      tracePromo: { method: "POST", path: "/v1/debug/trace-promo", auth: "bearer" },
    },
    resources: [
      {
        uri: CONVERT_CONFIG_SCHEMA_RESOURCE_URI,
        name: `${CONVERT_CONFIG_SCHEMA_ID} JSON Schema`,
        mimeType: "application/schema+json",
      },
    ],
    tools: CONVERT_MCP_TOOLS,
  };
}
