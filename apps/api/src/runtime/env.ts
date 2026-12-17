import { isValidUuid } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { z } from "zod";
import { adminTokenMap, type AdminSessionResolver } from "../admin-auth.ts";
import {
  consoleOidcMode,
  createConsoleOidcResolver,
  validateConsoleOidcConfig,
} from "../console-oidc.ts";
import {
  parseLeadTargetUrl,
  type PromoLeadTargetResolver,
  type PromoLeadWebhookTarget,
} from "../routes/promo-leads.ts";
import { MIN_SECRET_BYTES } from "../signature.ts";

const strongValue = z
  .string()
  .refine((value) => Buffer.byteLength(value.trim()) >= MIN_SECRET_BYTES);
const secret = strongValue.transform((value) => new Secret(value));
const uuid = z.string().refine(isValidUuid).toLowerCase();
const adminEntries = z
  .array(
    z.strictObject({
      token: strongValue.regex(/^\S+$/),
      actor: z.string().trim().min(1),
      allowedTenantIds: z.union([z.literal("all"), z.array(uuid).min(1)]),
    }),
  )
  .min(1)
  .refine((entries) => new Set(entries.map(({ token }) => token)).size === entries.length);

const STATIC_ADMIN_KEYS = [
  "CONVERT_ADMIN_TOKEN",
  "CONVERT_ADMIN_ACTOR",
  "CONVERT_ADMIN_TENANT_IDS",
  "CONVERT_ADMIN_TOKENS_JSON",
] as const;

/**
 * Console OIDC governs admin auth only when `CONSOLE_OIDC_ENABLED=true`. Static tokens are then not required, and
 * configuring them alongside is refused so a denied Console token can never be retried as a static credential.
 */
function parseAdminSession(env: Record<string, string | undefined>): AdminSessionResolver {
  const mode = consoleOidcMode(env);
  if (mode === "off") return parseAdmins(env);
  if (mode === "invalid") throw new Error("Invalid CONSOLE_OIDC_ENABLED");
  if (STATIC_ADMIN_KEYS.some((key) => env[key] !== undefined)) {
    throw new Error("CONSOLE_OIDC_ENABLED=true cannot be combined with static admin tokens");
  }
  const config = validateConsoleOidcConfig(env);
  // The validator's result carries no input, so nothing configured can leak through this message.
  if (!config.ok) throw new Error("Invalid CONSOLE_OIDC configuration");
  return createConsoleOidcResolver(config.config);
}

function parseAdmins(env: Record<string, string | undefined>) {
  const {
    CONVERT_ADMIN_TOKEN: token,
    CONVERT_ADMIN_ACTOR: actor,
    CONVERT_ADMIN_TENANT_IDS: ids,
    CONVERT_ADMIN_TOKENS_JSON: json,
  } = env;
  let input: unknown;
  if (json !== undefined) {
    if (token !== undefined || actor !== undefined || ids !== undefined) {
      throw new Error("Configure only one CONVERT_ADMIN_TOKEN or CONVERT_ADMIN_TOKENS_JSON mode");
    }
    try {
      input = JSON.parse(json);
    } catch {
      // JSON.parse errors can include a fragment of the input.
      throw new Error("Invalid CONVERT_ADMIN_TOKENS_JSON");
    }
  } else {
    input = [
      {
        token,
        actor: actor ?? "admin",
        allowedTenantIds: ids === "all" ? ids : ids?.split(",").map((id) => id.trim()),
      },
    ];
  }
  const result = adminEntries.safeParse(input);
  if (!result.success) {
    throw new Error("Invalid CONVERT_ADMIN_TOKEN and scope or CONVERT_ADMIN_TOKENS_JSON");
  }
  return adminTokenMap(
    result.data.map(({ token: bearer, ...principal }) => [new Secret(bearer), principal] as const),
  );
}

const integer = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max));

const environment = z.object({
  DATABASE_URL: z
    .string()
    .regex(/^postgres(?:ql)?:\/\//i)
    .refine((value) => URL.canParse(value) && new URL(value).hostname !== ""),
  CONVERT_SUBJECT_HASH_KEY: secret,
  CONVERT_PROVIDER_SECRET: secret,
  CONVERT_STOREFRONT_SESSION_SECRET: secret.optional(),
  HOST: z.union([z.hostname(), z.ipv4(), z.ipv6()]).default("127.0.0.1"),
  PORT: integer(0, 65535).default(4420),
  PG_POOL_MAX: integer(1, 100).default(10),
  CONVERT_RENDER_TIMEOUT_MS: integer(1, 800).optional(),
  CONVERT_WORKER_POLL_MS: integer(100, 60000).default(1000),
  CONVERT_WORKER_CONCURRENCY: integer(1, 32).default(4),
  CONVERT_RUN_MIGRATIONS: z.enum(["true", "false"]).default("false"),
});

const commerceBinding = z.object({
  COMMERCE_ORG_ID: uuid,
  COMMERCE_CLIENT_ID: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^[^\p{Cc}]+$/u),
  COMMERCE_CLIENT_SECRET: secret,
  COMMERCE_SHOP_DOMAIN: z
    .string()
    .toLowerCase()
    .max(253)
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/),
});

function parseCommerce(env: Record<string, string | undefined>) {
  if (Object.keys(commerceBinding.shape).every((key) => env[key] === undefined)) return undefined;
  const result = commerceBinding.safeParse(env);
  if (!result.success) throw new Error("Incomplete or invalid COMMERCE binding");
  return {
    orgId: result.data.COMMERCE_ORG_ID,
    clientId: result.data.COMMERCE_CLIENT_ID,
    clientSecret: result.data.COMMERCE_CLIENT_SECRET,
    shopDomain: result.data.COMMERCE_SHOP_DOMAIN,
  };
}

const leadBindings = z
  .array(
    z.strictObject({
      tenantId: uuid,
      slotRef: z.string().trim().min(1).max(256),
      url: z.string().refine((url) => parseLeadTargetUrl(url) !== null),
      secret,
    }),
  )
  .min(1);

function parseLeadTargets(json: string | undefined): PromoLeadTargetResolver | undefined {
  if (json === undefined) return undefined;
  const targets = new Map<string, PromoLeadWebhookTarget>();
  try {
    for (const { tenantId, slotRef, url, secret: signingKey } of leadBindings.parse(
      JSON.parse(json),
    )) {
      const key = tenantId + ":" + slotRef;
      if (targets.has(key)) throw new Error("Duplicate lead target");
      targets.set(key, { url, secret: signingKey });
    }
  } catch {
    throw new Error("Invalid CONVERT_LEAD_TARGETS_JSON");
  }
  return ({ tenantId, slotRef }) => targets.get(tenantId + ":" + slotRef) ?? null;
}

const previousStorefrontSecretsSchema = z.array(secret).min(1).max(8);

function parsePreviousStorefrontSecrets(
  json: string | undefined,
  primary: Secret | undefined,
): readonly Secret[] | undefined {
  if (json === undefined) return undefined;
  if (primary === undefined) {
    throw new Error(
      "CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON requires CONVERT_STOREFRONT_SESSION_SECRET",
    );
  }
  try {
    return previousStorefrontSecretsSchema.parse(JSON.parse(json));
  } catch {
    throw new Error("Invalid CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON");
  }
}

export function parseRuntimeEnv(env: Record<string, string | undefined>) {
  const result = environment.safeParse(env);
  if (!result.success) {
    // Only include names from the fixed schema, never input or validator messages.
    const keys = new Set(result.error.issues.map((issue) => issue.path[0]));
    throw new Error(`Invalid runtime configuration: ${[...keys].join(", ")}`);
  }
  const values = result.data;
  const storefrontSessionPreviousSecrets = parsePreviousStorefrontSecrets(
    env.CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON,
    values.CONVERT_STOREFRONT_SESSION_SECRET,
  );
  return {
    databaseUrl: values.DATABASE_URL,
    subjectHashKey: values.CONVERT_SUBJECT_HASH_KEY,
    providerSecret: values.CONVERT_PROVIDER_SECRET,
    storefrontSessionSecret: values.CONVERT_STOREFRONT_SESSION_SECRET,
    storefrontSessionPreviousSecrets,
    resolveLeadWebhookTarget: parseLeadTargets(env.CONVERT_LEAD_TARGETS_JSON),
    resolveAdminSession: parseAdminSession(env),
    host: values.HOST,
    port: values.PORT,
    pgPoolMax: values.PG_POOL_MAX,
    renderTimeoutMs: values.CONVERT_RENDER_TIMEOUT_MS,
    workerPollMs: values.CONVERT_WORKER_POLL_MS,
    workerConcurrency: values.CONVERT_WORKER_CONCURRENCY,
    runMigrations: values.CONVERT_RUN_MIGRATIONS === "true",
    commerce: parseCommerce(env),
  } as const;
}

export type RuntimeConfig = ReturnType<typeof parseRuntimeEnv>;

export function summarizeRuntimeConfig(config: RuntimeConfig) {
  return {
    host: config.host,
    port: config.port,
    pgPoolMax: config.pgPoolMax,
    renderTimeoutMs: config.renderTimeoutMs,
    workerPollMs: config.workerPollMs,
    workerConcurrency: config.workerConcurrency,
    runMigrations: config.runMigrations,
    commerceEnabled: config.commerce !== undefined,
  };
}
