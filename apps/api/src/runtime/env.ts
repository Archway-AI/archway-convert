import { isValidUuid } from "@archwayai/convert-db";
import {
  parseConvertShadowSinkUrl,
  parseShopifyCatalogBridgeUrl,
  Secret,
} from "@archwayai/convert-host";
import { z } from "zod";
import { ADMIN_SCOPES, adminTokenMap, type AdminSessionResolver } from "../admin-auth.ts";
import {
  assertUnambiguousAdminAuthMode,
  createConsoleOidcResolver,
  validateConsoleOidcConfig,
} from "../console-oidc.ts";
import {
  parseLeadTargetUrl,
  type PromoLeadTargetResolver,
  type PromoLeadWebhookTarget,
} from "../routes/promo-leads.ts";
import {
  createTenantProviderSecretResolver,
  MIN_SECRET_BYTES,
  type ProviderSecretResolver,
} from "../signature.ts";

/** Secrets must carry at least 256 bits of key material when NODE_ENV=production. */
export const MIN_PROD_SECRET_BYTES = 32;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TLS_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

export type ProviderKeyMode = "shared" | "per_tenant" | "derived";

const strongValue = z.string().refine((value) => isStrongForMode(value, false));
const secret = strongValue.transform((value) => new Secret(value));
const uuid = z.string().refine(isValidUuid).toLowerCase();
const isProduction = (env: Record<string, string | undefined>): boolean =>
  env.NODE_ENV === "production";

/** Trimmed UTF-8 length against the mode's floor, so padding can never satisfy the production minimum. */
export function isStrongForMode(raw: string, isProd: boolean): boolean {
  return (
    Buffer.byteLength(raw.trim(), "utf8") >= (isProd ? MIN_PROD_SECRET_BYTES : MIN_SECRET_BYTES)
  );
}

function adminEntriesFor(isProd: boolean) {
  const strongToken = z.string().refine((value) => isStrongForMode(value, isProd));
  return z
    .array(
      z.strictObject({
        token: strongToken.regex(/^\S+$/),
        actor: z.string().trim().min(1),
        allowedTenantIds: z.union([z.literal("all"), z.array(uuid).min(1)]),
        actorKind: z.enum(["person", "agent"]).optional(),
        scopes: z
          .array(z.enum(ADMIN_SCOPES))
          .min(1)
          .max(ADMIN_SCOPES.length)
          .refine((scopes) => new Set(scopes).size === scopes.length)
          .optional(),
      }),
    )
    .min(1)
    .refine((entries) => new Set(entries.map(({ token }) => token)).size === entries.length);
}

const STATIC_ADMIN_KEYS = [
  "CONVERT_ADMIN_TOKEN",
  "CONVERT_ADMIN_ACTOR",
  "CONVERT_ADMIN_TENANT_IDS",
  "CONVERT_ADMIN_TOKENS_JSON",
] as const;

function parseShadowMode(env: Record<string, string | undefined>): boolean {
  const raw = env.CONVERT_SHADOW_MODE;
  if (raw === undefined || raw === "") return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new Error("Invalid CONVERT_SHADOW_MODE");
}

function parseShopifyAdminSessionAuthEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env.SHOPIFY_ADMIN_SESSION_AUTH_ENABLED;
  if (raw === undefined || raw === "" || raw === "false") return false;
  if (raw === "true") return true;
  throw new Error("Invalid SHOPIFY_ADMIN_SESSION_AUTH_ENABLED");
}

function parseShopifyAdminSessionAutoProvision(env: Record<string, string | undefined>): boolean {
  const raw = env.SHOPIFY_ADMIN_SESSION_AUTO_PROVISION;
  if (raw === undefined || raw === "" || raw === "false") return false;
  if (raw === "true") return true;
  throw new Error("Invalid SHOPIFY_ADMIN_SESSION_AUTO_PROVISION");
}

/**
 * The bearer resolvers for admin routes. With Shopify Admin session auth on, static admin tokens are refused and
 * Console OIDC is optional; otherwise exactly one of Console OIDC or static tokens is required, as before.
 */
function parseAdminSession(
  env: Record<string, string | undefined>,
  shopifyAdminSessionAuth: boolean,
): AdminSessionResolver | undefined {
  const { mode, activeStaticKeys } = assertUnambiguousAdminAuthMode(env, STATIC_ADMIN_KEYS);
  if (shopifyAdminSessionAuth && activeStaticKeys.length > 0) {
    throw new Error(
      `SHOPIFY_ADMIN_SESSION_AUTH_ENABLED=true cannot be combined with static admin tokens (${activeStaticKeys.join(", ")})`,
    );
  }
  if (mode === "oidc") {
    const config = validateConsoleOidcConfig(env);
    if (!config.ok) throw new Error("Invalid CONSOLE_OIDC configuration");
    return createConsoleOidcResolver(config.config);
  }
  return shopifyAdminSessionAuth ? undefined : parseAdmins(env);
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
  const result = adminEntriesFor(isProduction(env)).safeParse(input);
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
  CONVERT_PROVIDER_SECRET: secret.optional(),
  CONVERT_PROVIDER_KEY_MODE: z.enum(["shared", "per_tenant", "derived"]).optional(),
  CONVERT_DATABASE_SSL_OPTIONAL: z.enum(["true", "false"]).default("false"),
  CONVERT_STOREFRONT_SESSION_SECRET: secret.optional(),
  CONVERT_POST_PURCHASE_SIGNING_KEY: secret.optional(),
  CONVERT_APPROVAL_SIGNING_KEY: secret.optional(),
  CONVERT_MCP_ALLOWED_ORIGINS: z.string().optional(),
  HOST: z.union([z.hostname(), z.ipv4(), z.ipv6()]).default("127.0.0.1"),
  PORT: integer(0, 65535).default(4420),
  PG_POOL_MAX: integer(1, 100).default(10),
  CONVERT_RENDER_TIMEOUT_MS: integer(1, 800).optional(),
  CONVERT_WORKER_POLL_MS: integer(100, 60000).default(1000),
  CONVERT_WORKER_CONCURRENCY: integer(1, 32).default(4),
  CONVERT_WORKER_MAX_PER_TENANT_CONCURRENCY: integer(1, 32).optional(),
  CONVERT_POST_PURCHASE_RETENTION_DAYS: integer(1, 365).default(30),
  // 0 disables the sweep. Otherwise at least a minute, at most a day.
  CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.union([z.literal(0), z.int().min(60_000).max(86_400_000)]))
    .default(3_600_000),
  CONVERT_TRUSTED_PROXY_HOPS: integer(0, 10).default(0),
  CONVERT_RUN_MIGRATIONS: z.enum(["true", "false"]).default("false"),
  /** Signs the flagship Shopify App's `/v1/host/shopify/shell/*` lifecycle calls. Unset: those routes are 404. */
  SHOPIFY_SHELL_PROVISIONING_SECRET: secret.optional(),
  /** Mounts `/v1/surveys/hosted/*` on PostgreSQL; needs CONVERT_HOSTED_SURVEY_SIGNING_SECRET. Default off (404). */
  CONVERT_ENABLE_HOSTED_SURVEYS: z.enum(["true", "false"]).default("false"),
  /** Signs hosted survey links. The link signer needs at least 32 bytes in every mode. */
  CONVERT_HOSTED_SURVEY_SIGNING_SECRET: z
    .string()
    .refine((value) => isStrongForMode(value, true))
    .transform((value) => new Secret(value))
    .optional(),
  /** Mounts `/v1/quizzes/*` on PostgreSQL; needs CONVERT_STOREFRONT_SESSION_SECRET. Default off (404). */
  CONVERT_ENABLE_QUIZZES: z.enum(["true", "false"]).default("false"),
  /** Enables PG18 LISTEN/NOTIFY push invalidation for 0-RTT warm WorkspaceSnapshot hits (falls back to 1-RTT probe if disconnected). */
  CONVERT_SNAPSHOT_LISTEN_ENABLED: z.enum(["true", "false"]).default("false"),
  /** Optional direct PostgreSQL URL for LISTEN when DATABASE_URL routes through PgBouncer transaction pooling. */
  CONVERT_SNAPSHOT_LISTEN_DATABASE_URL: z
    .string()
    .regex(/^postgres(?:ql)?:\/\//i)
    .refine((value) => URL.canParse(value) && new URL(value).hostname !== "")
    .optional(),
  /** Maximum age (ms) of a LISTEN-validated snapshot before one 1-RTT safety revision probe refreshes it. */
  CONVERT_SNAPSHOT_PROBE_TTL_MS: integer(1_000, 300_000).default(30_000),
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

const httpsOrigin = z.string().refine((raw) => {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  return url.protocol === "https:" && url.origin === raw;
});

const installedCommerceHost = z.object({
  COMMERCE_HOST_ORIGIN: httpsOrigin,
  CONVERT_APP_ORIGIN: httpsOrigin,
  CONVERT_CUSTODY_ORIGIN: httpsOrigin,
  CONVERT_CUSTODY_TOKEN: secret,
  CONVERT_DISPATCH_ORIGIN: httpsOrigin,
  CONVERT_DISPATCH_SECRET: z
    .string()
    .refine((value) => isStrongForMode(value, true))
    .transform((value) => new Secret(value)),
});

function parseInstalledCommerceHost(
  env: Record<string, string | undefined>,
  commerce: ReturnType<typeof parseCommerce>,
) {
  if (Object.keys(installedCommerceHost.shape).every((key) => env[key] === undefined))
    return undefined;
  const result = installedCommerceHost.safeParse(env);
  if (
    !result.success ||
    !commerce ||
    !/^[a-z0-9][a-z0-9_-]*\.myshopify\.com$/.test(commerce.shopDomain)
  ) {
    throw new Error("Incomplete or invalid installed Commerce host");
  }
  return {
    ...commerce,
    origin: result.data.COMMERCE_HOST_ORIGIN,
    appOrigin: result.data.CONVERT_APP_ORIGIN,
    custodyOrigin: result.data.CONVERT_CUSTODY_ORIGIN,
    custodyToken: result.data.CONVERT_CUSTODY_TOKEN,
    dispatchOrigin: result.data.CONVERT_DISPATCH_ORIGIN,
    dispatchSecret: result.data.CONVERT_DISPATCH_SECRET,
  };
}

/** The Admin scopes Convert needs. Must match `shopify.app.toml` and `docs/shopify-plus-deploy.md`. */
export const SHOPIFY_REQUIRED_SCOPES = [
  "read_products",
  "read_orders",
  "write_orders",
  "read_discounts",
  "write_discounts",
  "write_cart_transforms",
] as const;
/**
 * The only Admin API version Convert runs against: `@archwayai/host-kit` pins `ApiVersion.October26`, so recording any
 * other version in `host_connections` would misdescribe every call actually sent.
 */
export const SUPPORTED_SHOPIFY_API_VERSION = "2026-10";
export const DEFAULT_SHOPIFY_API_VERSION = SUPPORTED_SHOPIFY_API_VERSION;

const SHOPIFY_KEYS = [
  "SHOPIFY_API_KEY",
  "SHOPIFY_APP_SECRET",
  "SHOPIFY_APP_ORIGIN",
  "SHOPIFY_API_VERSION",
  "SHOPIFY_SCOPES",
] as const;
const SCOPE_RE = /^[a-z_]{1,64}$/;

/** An `https:` origin with nothing after the host; plain `http:` only for loopback outside production. */
function parseAppOrigin(raw: string | undefined, isProd: boolean): string | undefined {
  if (raw === undefined || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  const schemeOk = url.protocol === "https:" || (!isProd && url.protocol === "http:" && loopback);
  if (
    !schemeOk ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== "/" ||
    !(raw === url.origin || raw === url.origin + "/")
  ) {
    return undefined;
  }
  return url.origin;
}

function parseShopifyScopes(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return SHOPIFY_REQUIRED_SCOPES;
  const scopes = raw.split(",").map((scope) => scope.trim());
  if (scopes.some((scope) => !SCOPE_RE.test(scope))) return undefined;
  const unique = [...new Set(scopes)];
  return SHOPIFY_REQUIRED_SCOPES.every((scope) => unique.includes(scope)) ? unique : undefined;
}

const shopifyBinding = z.object({
  SHOPIFY_API_KEY: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^[^\p{Cc}]+$/u),
  SHOPIFY_APP_SECRET: secret,
  SHOPIFY_APP_ORIGIN: z.string(),
  SHOPIFY_API_VERSION: z
    .literal(SUPPORTED_SHOPIFY_API_VERSION)
    .default(SUPPORTED_SHOPIFY_API_VERSION),
  SHOPIFY_SCOPES: z.string().optional(),
});

/** All-or-nothing: no SHOPIFY_* key means no Shopify binding; any key means the required ones must all be valid. */
function parseShopify(env: Record<string, string | undefined>) {
  if (SHOPIFY_KEYS.every((key) => env[key] === undefined)) return undefined;
  const result = shopifyBinding.safeParse(env);
  const appOrigin = parseAppOrigin(env.SHOPIFY_APP_ORIGIN, isProduction(env));
  const scopes = parseShopifyScopes(env.SHOPIFY_SCOPES);
  if (!result.success || appOrigin === undefined || scopes === undefined) {
    throw new Error("Incomplete or invalid SHOPIFY binding");
  }
  return {
    apiKey: result.data.SHOPIFY_API_KEY,
    appSecret: result.data.SHOPIFY_APP_SECRET,
    appOrigin,
    apiVersion: result.data.SHOPIFY_API_VERSION,
    scopes,
  } as const;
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

function parseLeadTargets(
  json: string | undefined,
): { readonly resolve: PromoLeadTargetResolver; readonly secrets: readonly Secret[] } | undefined {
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
  return {
    resolve: ({ tenantId, slotRef }) => targets.get(tenantId + ":" + slotRef) ?? null,
    secrets: [...targets.values()].map((target) => target.secret),
  };
}

const previousStorefrontSecretsSchema = z.array(secret).min(1).max(8);

/** Comma-separated exact `https:` origins (scheme + host + optional port, nothing else). Empty means none. */
export function parseMcpAllowedOrigins(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const origins = raw.split(",").map((value) => value.trim());
  for (const origin of origins) {
    const url = URL.canParse(origin) ? new URL(origin) : null;
    if (url === null || url.protocol !== "https:" || url.origin !== origin) {
      throw new Error(
        "Invalid CONVERT_MCP_ALLOWED_ORIGINS: each entry must be an exact https origin",
      );
    }
  }
  return [...new Set(origins)];
}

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

const tenantSecretMap = z.record(uuid, secret);

function parseTenantProviderSecrets(json: string | undefined): [string, Secret][] | undefined {
  if (json === undefined) return undefined;
  try {
    const parsed = tenantSecretMap.parse(JSON.parse(json));
    const entries = Object.entries(parsed);
    if (entries.length === 0) throw new Error("empty");
    return entries;
  } catch {
    throw new Error("Invalid CONVERT_TENANT_PROVIDER_SECRETS_JSON");
  }
}

interface ProviderKeys {
  readonly mode: ProviderKeyMode;
  readonly providerSecret: Secret | undefined;
  readonly resolveProviderSecret: ProviderSecretResolver | undefined;
  readonly all: readonly Secret[];
}

function parseProviderKeys(
  env: Record<string, string | undefined>,
  master: Secret | undefined,
  requested: ProviderKeyMode | undefined,
): ProviderKeys {
  const explicit = parseTenantProviderSecrets(env.CONVERT_TENANT_PROVIDER_SECRETS_JSON);
  const mode: ProviderKeyMode = requested ?? (explicit === undefined ? "shared" : "per_tenant");
  if (mode === "shared") {
    if (master === undefined || explicit !== undefined) {
      throw new Error(
        "Invalid provider key configuration: shared mode needs only CONVERT_PROVIDER_SECRET",
      );
    }
    return { mode, providerSecret: master, resolveProviderSecret: undefined, all: [master] };
  }
  if (mode === "per_tenant") {
    if (explicit === undefined) {
      throw new Error(
        "Invalid provider key configuration: per_tenant mode needs CONVERT_TENANT_PROVIDER_SECRETS_JSON",
      );
    }
    return {
      mode,
      providerSecret: undefined,
      resolveProviderSecret: createTenantProviderSecretResolver({ explicit }),
      all: explicit.map(([, value]) => value),
    };
  }
  if (master === undefined) {
    throw new Error(
      "Invalid provider key configuration: derived mode needs CONVERT_PROVIDER_SECRET",
    );
  }
  return {
    mode,
    providerSecret: undefined,
    resolveProviderSecret: createTenantProviderSecretResolver({
      explicit,
      masterSecret: master,
      deriveFallback: true,
    }),
    all: [master, ...(explicit ?? []).map(([, value]) => value)],
  };
}

function assertProductionDatabaseUrl(
  env: Record<string, string | undefined>,
  key: "DATABASE_URL" | "CONVERT_SNAPSHOT_LISTEN_DATABASE_URL" = "DATABASE_URL",
): void {
  const raw = env[key];
  if (raw === undefined) return;
  const url = new URL(raw);
  const query = new Map<string, string[]>();
  const sslKeys: string[] = [];
  for (const [paramKey, value] of url.searchParams) {
    const lower = paramKey.toLowerCase();
    if (lower === "sslmode") sslKeys.push(paramKey);
    query.set(lower, [...(query.get(lower) ?? []), value]);
  }
  const modes = query.get("sslmode") ?? [];
  if (modes.length > 1) throw new Error(`Ambiguous sslmode in ${key}`);
  // pg-connection-string reads `sslmode` and its value case-sensitively, so only the exact lowercase spelling
  // is guaranteed to enable TLS; any other casing would be silently ignored by the driver.
  if (modes[0] !== undefined && sslKeys[0] === "sslmode" && TLS_SSL_MODES.has(modes[0])) return;
  if (env.CONVERT_DATABASE_SSL_OPTIONAL === "true") return;
  // Without strict TLS the only safe target is a single loopback host; `host`/`hostaddr` query overrides and
  // comma-separated multi-host lists can redirect the connection past the hostname checked here.
  const overridden = query.has("host") || query.has("hostaddr");
  if (overridden || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(
      `Invalid runtime configuration: ${key} requires sslmode=require|verify-ca|verify-full in production`,
    );
  }
}

function assertProductionHardening(
  env: Record<string, string | undefined>,
  secrets: Record<string, readonly (Secret | undefined)[]>,
): void {
  if (!isProduction(env)) return;
  const weak = Object.entries(secrets)
    .filter(([, values]) =>
      values.some((value) => value !== undefined && !isStrongForMode(value.reveal(), true)),
    )
    .map(([key]) => key);
  if (weak.length > 0) {
    throw new Error(
      `Invalid runtime configuration: ${weak.join(", ")} must be at least ${MIN_PROD_SECRET_BYTES} bytes in production`,
    );
  }
  assertProductionDatabaseUrl(env, "DATABASE_URL");
  assertProductionDatabaseUrl(env, "CONVERT_SNAPSHOT_LISTEN_DATABASE_URL");
}

function parseShopifyCatalogBridge(env: Record<string, string | undefined>): string | undefined {
  const raw = env.CONVERT_SHOPIFY_CATALOG_BRIDGE_URL;
  if (raw === undefined) return undefined;
  const origin = parseShopifyCatalogBridgeUrl(raw);
  if (origin === undefined) {
    throw new Error("Invalid CONVERT_SHOPIFY_CATALOG_BRIDGE_URL");
  }
  return origin;
}

export function parseRuntimeEnv(env: Record<string, string | undefined>) {
  const result = environment.safeParse(env);
  if (!result.success) {
    const keys = new Set(result.error.issues.map((issue) => issue.path[0]));
    throw new Error(`Invalid runtime configuration: ${[...keys].join(", ")}`);
  }
  const values = result.data;
  const providerKeys = parseProviderKeys(
    env,
    values.CONVERT_PROVIDER_SECRET,
    values.CONVERT_PROVIDER_KEY_MODE,
  );
  const storefrontSessionPreviousSecrets = parsePreviousStorefrontSecrets(
    env.CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON,
    values.CONVERT_STOREFRONT_SESSION_SECRET,
  );
  const leadTargets = parseLeadTargets(env.CONVERT_LEAD_TARGETS_JSON);
  const mcpAllowedOrigins = parseMcpAllowedOrigins(values.CONVERT_MCP_ALLOWED_ORIGINS);
  const commerce = parseCommerce(env);
  const shopify = parseShopify(env);
  const shopifyCatalogBridgeUrl = parseShopifyCatalogBridge(env);
  if (
    shopifyCatalogBridgeUrl !== undefined &&
    values.SHOPIFY_SHELL_PROVISIONING_SECRET === undefined
  ) {
    throw new Error(
      "CONVERT_SHOPIFY_CATALOG_BRIDGE_URL requires SHOPIFY_SHELL_PROVISIONING_SECRET",
    );
  }
  const shadowMode = parseShadowMode(env);
  const commerceHost = parseInstalledCommerceHost(env, commerce);
  if (
    commerceHost &&
    (shadowMode || shopifyCatalogBridgeUrl || shopify || values.SHOPIFY_SHELL_PROVISIONING_SECRET)
  ) {
    throw new Error("An installed Commerce host requires its own non-shadow process");
  }
  const shadowSinkUrl = parseConvertShadowSinkUrl(env.CONVERT_SHADOW_SINK_URL);
  const shopifyAdminSessionAuthEnabled = parseShopifyAdminSessionAuthEnabled(env);
  const shopifyAdminSessionAutoProvision = parseShopifyAdminSessionAutoProvision(env);
  if (shopifyAdminSessionAuthEnabled && shopify === undefined) {
    throw new Error(
      "SHOPIFY_ADMIN_SESSION_AUTH_ENABLED=true requires the SHOPIFY binding (SHOPIFY_API_KEY, SHOPIFY_APP_SECRET, SHOPIFY_APP_ORIGIN)",
    );
  }
  const resolveAdminSession = parseAdminSession(env, shopifyAdminSessionAuthEnabled);
  const enableHostedSurveys = values.CONVERT_ENABLE_HOSTED_SURVEYS === "true";
  const enableQuizzes = values.CONVERT_ENABLE_QUIZZES === "true";
  if (enableHostedSurveys && values.CONVERT_HOSTED_SURVEY_SIGNING_SECRET === undefined) {
    throw new Error(
      "CONVERT_ENABLE_HOSTED_SURVEYS=true requires CONVERT_HOSTED_SURVEY_SIGNING_SECRET",
    );
  }
  if (enableQuizzes && values.CONVERT_STOREFRONT_SESSION_SECRET === undefined) {
    throw new Error("CONVERT_ENABLE_QUIZZES=true requires CONVERT_STOREFRONT_SESSION_SECRET");
  }
  assertProductionHardening(env, {
    CONVERT_SUBJECT_HASH_KEY: [values.CONVERT_SUBJECT_HASH_KEY],
    CONVERT_PROVIDER_SECRET: [values.CONVERT_PROVIDER_SECRET, ...providerKeys.all],
    CONVERT_STOREFRONT_SESSION_SECRET: [values.CONVERT_STOREFRONT_SESSION_SECRET],
    CONVERT_STOREFRONT_SESSION_PREVIOUS_SECRETS_JSON: storefrontSessionPreviousSecrets ?? [],
    CONVERT_POST_PURCHASE_SIGNING_KEY: [values.CONVERT_POST_PURCHASE_SIGNING_KEY],
    CONVERT_APPROVAL_SIGNING_KEY: [values.CONVERT_APPROVAL_SIGNING_KEY],
    COMMERCE_CLIENT_SECRET: [commerce?.clientSecret],
    CONVERT_CUSTODY_TOKEN: [commerceHost?.custodyToken],
    CONVERT_DISPATCH_SECRET: [commerceHost?.dispatchSecret],
    SHOPIFY_APP_SECRET: [shopify?.appSecret],
    CONVERT_LEAD_TARGETS_JSON: leadTargets?.secrets ?? [],
    SHOPIFY_SHELL_PROVISIONING_SECRET: [values.SHOPIFY_SHELL_PROVISIONING_SECRET],
    CONVERT_HOSTED_SURVEY_SIGNING_SECRET: [values.CONVERT_HOSTED_SURVEY_SIGNING_SECRET],
  });
  return {
    databaseUrl: values.DATABASE_URL,
    subjectHashKey: values.CONVERT_SUBJECT_HASH_KEY,
    postPurchaseSigningKey: values.CONVERT_POST_PURCHASE_SIGNING_KEY,
    approvalSigningKey: values.CONVERT_APPROVAL_SIGNING_KEY,
    mcpAllowedOrigins,
    providerKeyMode: providerKeys.mode,
    providerSecret: providerKeys.providerSecret,
    resolveProviderSecret: providerKeys.resolveProviderSecret,
    storefrontSessionSecret: values.CONVERT_STOREFRONT_SESSION_SECRET,
    storefrontSessionPreviousSecrets,
    resolveLeadWebhookTarget: leadTargets?.resolve,
    resolveAdminSession,
    shopifyAdminSessionAuth:
      shopifyAdminSessionAuthEnabled && shopify !== undefined
        ? {
            apiKey: shopify.apiKey,
            appSecret: shopify.appSecret,
            autoProvision: shopifyAdminSessionAutoProvision,
          }
        : undefined,
    host: values.HOST,
    port: values.PORT,
    pgPoolMax: values.PG_POOL_MAX,
    renderTimeoutMs: values.CONVERT_RENDER_TIMEOUT_MS,
    workerPollMs: values.CONVERT_WORKER_POLL_MS,
    workerConcurrency: values.CONVERT_WORKER_CONCURRENCY,
    workerMaxPerTenantConcurrency: values.CONVERT_WORKER_MAX_PER_TENANT_CONCURRENCY,
    postPurchaseRetentionDays: values.CONVERT_POST_PURCHASE_RETENTION_DAYS,
    postPurchaseSweepIntervalMs: values.CONVERT_POST_PURCHASE_SWEEP_INTERVAL_MS,
    trustedProxyHops: values.CONVERT_TRUSTED_PROXY_HOPS,
    runMigrations: values.CONVERT_RUN_MIGRATIONS === "true",
    shadowMode,
    shadowSinkUrl,
    commerce,
    commerceHost,
    shopify,
    shopifyShellProvisioningSecret: values.SHOPIFY_SHELL_PROVISIONING_SECRET,
    shopifyCatalogBridgeUrl,
    enableHostedSurveys,
    hostedSurveySigningSecret: values.CONVERT_HOSTED_SURVEY_SIGNING_SECRET,
    enableQuizzes,
    snapshotListenEnabled: values.CONVERT_SNAPSHOT_LISTEN_ENABLED === "true",
    snapshotListenDatabaseUrl: values.CONVERT_SNAPSHOT_LISTEN_DATABASE_URL,
    snapshotProbeTtlMs: values.CONVERT_SNAPSHOT_PROBE_TTL_MS,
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
    workerMaxPerTenantConcurrency: config.workerMaxPerTenantConcurrency,
    postPurchaseRetentionDays: config.postPurchaseRetentionDays,
    postPurchaseSweepIntervalMs: config.postPurchaseSweepIntervalMs,
    runMigrations: config.runMigrations,
    providerKeyMode: config.providerKeyMode,
    approvalSigningEnabled: config.approvalSigningKey !== undefined,
    mcpAllowedOrigins: config.mcpAllowedOrigins.length,
    commerceEnabled: config.commerce !== undefined,
    shopifyEnabled: config.shopify !== undefined,
    shopifyAdminSessionAuthEnabled: config.shopifyAdminSessionAuth !== undefined,
    shopifyShellBridgeEnabled: config.shopifyShellProvisioningSecret !== undefined,
    shopifyCatalogBridgeEnabled: config.shopifyCatalogBridgeUrl !== undefined,
    hostedSurveysEnabled: config.enableHostedSurveys,
    quizzesEnabled: config.enableQuizzes,
    snapshotListenEnabled: config.snapshotListenEnabled,
    snapshotListenDirectUrlConfigured: config.snapshotListenDatabaseUrl !== undefined,
    snapshotProbeTtlMs: config.snapshotProbeTtlMs,
    ...(config.shadowMode
      ? { shadowMode: true, shadowSinkConfigured: config.shadowSinkUrl !== undefined }
      : {}),
  };
}
