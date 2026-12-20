import type { ConvertHostPort, Secret } from "@archwayai/convert-host";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { routePath } from "hono/route";
import type pg from "pg";
import { MAX_CONFIG_BODY_BYTES } from "@archwayai/convert-config";
import { adminSession, requireAdminScope, type AdminSessionResolver } from "./admin-auth.ts";
import { createHumanApprovalVerifier } from "./approval.ts";
import { createActiveTenantCache, withSnapshotCache } from "./cache.ts";
import type { Context, MiddlewareHandler } from "hono";
import {
  clientRateLimitKey,
  MAX_TRUSTED_PROXY_HOPS,
  createRateLimitMiddleware,
  PRE_AUTH_BURST_MULTIPLIER,
  verifiedTenantRateLimitKey,
  STOREFRONT_LEADS_LIMIT,
  STOREFRONT_OFFERS_LIMIT,
  STOREFRONT_PROMOS_LIMIT,
  STOREFRONT_SURVEYS_LIMIT,
  TokenBucketLimiter,
  type TokenBucketConfig,
} from "./rate-limit.ts";
import { ConvertTelemetry, createTelemetryMiddleware } from "./telemetry.ts";
import { checkoutBlocksRoutes, commerceCheckoutBlocksRoutes } from "./routes/checkout-blocks.ts";
import {
  configRoutes,
  experimentRoutes,
  publicConfigRoutes,
  type ConfigRouteOptions,
} from "./routes/config.ts";
import { hostLifecycleRoutes, type HostLifecycleDeps } from "./routes/host-lifecycle.ts";
import {
  promoLeadsRoutes,
  type PinnedHttpsSender,
  type PromoLeadTargetResolver,
} from "./routes/promo-leads.ts";
import { analyticsRoutes } from "./routes/analytics.ts";
import { debugRoutes } from "./routes/debug.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { offersRoutes } from "./routes/offers.ts";
import { postPurchaseRoutes } from "./routes/post-purchase.ts";
import { promosRoutes } from "./routes/promos.ts";
import { commerceSurveyRoutes, surveyRoutes } from "./routes/surveys.ts";
import { webhooksRoutes, type WebhooksConfig } from "./routes/webhooks.ts";
import {
  SHOPIFY_CHECKOUT_EXTENSION_PATHS,
  SHOPIFY_POST_PURCHASE_EXTENSION_PATHS,
  shopifyCheckoutOrSignedRequests,
  shopifyExtensionCors,
  shopifyPostPurchaseOrSignedRequests,
} from "./shopify-session-auth.ts";
import {
  commerceSignedRequests,
  createReplayGuard,
  isStrongSecret,
  MIN_SECRET_BYTES,
  signedRequests,
  type CommerceTenantResolver,
  type ProviderSecretResolver,
  type ProviderSecrets,
} from "./signature.ts";

export interface StorefrontSession {
  readonly tenantId: string;
  /** Set only for authenticated, consented cart impressions from the storefront host. */
  readonly promoCart?:
    | {
        readonly token: string;
        readonly currencyCode: string;
        readonly subtotalCents: number;
      }
    | undefined;
}

export type TenantRateLimitCheck = (
  c: Context,
  route: string,
  tenantId: string,
) => Response | undefined;

export interface ApiDeps extends ConfigRouteOptions, HostLifecycleDeps {
  readonly resolveLeadWebhookTarget?: PromoLeadTargetResolver | undefined;
  readonly sendLead?: PinnedHttpsSender | undefined;
  readonly shopifyAppSecret?: Secret;
  readonly shopifyApiKey?: string;
  readonly postPurchaseSigningKey?: Secret;
  /** Verifies the human approval warrants agent principals must present for live writes; unset = agents cannot write. */
  readonly approvalSigningKey?: Secret | undefined;
  /** Exact origins allowed to call `/v1/mcp` from a browser; any other request carrying `Origin` is refused. */
  readonly mcpAllowedOrigins?: readonly string[] | undefined;
  /**
   * Internal: set by `createApp` for route modules. Applies the per-verified-tenant bucket after authentication
   * and returns a 429 response when the bucket is empty.
   */
  readonly checkTenantRateLimit?: TenantRateLimitCheck | undefined;
  /** A configured resolver must authenticate the request and fix its tenant. */
  readonly resolveStorefrontSession?: (
    request: Request,
  ) => Promise<StorefrontSession | null> | StorefrontSession | null;
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
  /**
   * One key that signs and verifies CHECKOUTBLOCKS1 traffic for every tenant. Set exactly one of this and
   * `resolveProviderSecret`.
   */
  readonly providerSecret?: Secret | undefined;
  /** Per-tenant provider keys, selected by the `X-Archway-Tenant-Id` header the body must agree with. */
  readonly resolveProviderSecret?: ProviderSecretResolver | undefined;
  /** Reject a replayed signed request inside the timestamp window. Defaults to on; tests that resend bytes opt out. */
  readonly dedupeReplays?: boolean | undefined;
  /** Optional Commerce CHECKOUTBLOCKS1B resolver mapping `X-Archway-Client-Id` / `X-Archway-Org-Id` to tenant + secret. */
  readonly resolveCommerceTenant?: CommerceTenantResolver | undefined;
  /** Optional inbound host webhook receivers/resolvers for `POST /v1/webhooks/commerce` and `/v1/webhooks/shopify`. */
  readonly webhooks?: WebhooksConfig | undefined;
  /** Keys experiment bucketing, exposure hashes, and cart token hashes. */
  readonly subjectHashKey: Secret;
  /** Authenticates Config-as-Code admin bearer tokens and binds the audit actor and tenant scope. */
  readonly resolveAdminSession: AdminSessionResolver;
  /** Render budget, clamped to at most 800 ms. */
  readonly renderTimeoutMs?: number | undefined;
  /** Defaults to true. Only an explicit `false` accepts untimestamped (replayable) requests. */
  readonly requireTimestamp?: boolean | undefined;
  readonly timestampToleranceSeconds?: number | undefined;
  readonly now?: (() => Date) | undefined;
  /** Shared in-process telemetry registry. Defaults to a fresh one per app. */
  readonly telemetry?: ConvertTelemetry | undefined;
  /** Receives one zero-PII JSON line per request. Omit to log nothing. */
  readonly onTelemetryLog?: ((line: string) => void) | undefined;
  /**
   * Per-client storefront token buckets. `false` disables them (e.g. single-IP load tests). Forwarded
   * client-IP headers are ignored unless `trustProxy` is explicitly true.
   */
  readonly rateLimits?:
    | false
    | {
        /** Legacy: `true` means one trusted proxy hop. Prefer `trustedProxyHops`. */
        readonly trustProxy?: boolean | undefined;
        /** Trusted reverse-proxy hops (0..10, default 0). The client IP is the rightmost-untrusted `X-Forwarded-For` entry. */
        readonly trustedProxyHops?: number | undefined;
        readonly offers?: TokenBucketConfig | undefined;
        readonly promos?: TokenBucketConfig | undefined;
        readonly leads?: TokenBucketConfig | undefined;
        readonly surveys?: TokenBucketConfig | undefined;
      }
    | undefined;
}

const READY_TIMEOUT_MS = 2_000;
const READY_STATEMENT_TIMEOUT_MS = 1_000;
/** A 250-line cart is well under this; anything larger is refused before it is buffered or verified. */
export const MAX_SIGNED_BODY_BYTES = 256 * 1024;
export { MAX_CONFIG_BODY_BYTES };
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

const NO_STORE_CACHE_CONTROL = "private, no-store";
const PROBE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;
const ADMIN_ERROR_SECURITY_HEADERS = {
  "cache-control": NO_STORE_CACHE_CONTROL,
  vary: "Authorization",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

/** Hono's `onError`, `notFound`, and `bodyLimit` build fresh responses, so set the header there too. */
function storefrontNoStore(path: string): Record<string, string> | undefined {
  if (
    /^\/v1\/(?:config|debug|mcp|metrics|analytics|experiments)(?:\/|$)|^\/v1\/surveys\/summary(?:\/|$)/.test(
      path,
    )
  ) {
    return { ...ADMIN_ERROR_SECURITY_HEADERS };
  }
  return /^\/v1\/(?:offers|promos|checkout-blocks|surveys|post-purchase)(?:\/|$)|^\/(?:v1\/host\/)?oauth(?:\/|$)/.test(
    path,
  )
    ? { "cache-control": NO_STORE_CACHE_CONTROL }
    : undefined;
}

/** Marks every response private, including those an inner auth or size middleware returns early. */
const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set("cache-control", NO_STORE_CACHE_CONTROL);
};

function providerSecrets(deps: ApiDeps): ProviderSecrets {
  if (deps.providerSecret !== undefined && deps.resolveProviderSecret !== undefined) {
    throw new Error("Set providerSecret or resolveProviderSecret, not both");
  }
  if (deps.resolveProviderSecret !== undefined) {
    return { kind: "per_tenant", resolve: deps.resolveProviderSecret };
  }
  if (deps.providerSecret === undefined) {
    throw new Error("A providerSecret or resolveProviderSecret is required");
  }
  return { kind: "shared", secret: deps.providerSecret };
}

async function probe(pool: pg.Pool): Promise<boolean> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("begin read only");
    await client.query("select set_config('statement_timeout', $1, true)", [
      String(READY_STATEMENT_TIMEOUT_MS),
    ]);
    await client.query("select 1");
    await client.query("commit");
    return true;
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    client.release(broken);
  }
}

async function databaseReady(pool: pg.Pool): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
  });
  const ready = await Promise.race([
    probe(pool).then(
      () => true,
      () => false,
    ),
    timeout,
  ]);
  clearTimeout(timer);
  return ready;
}

export function createApp(deps: ApiDeps): Hono {
  if (!isStrongSecret(deps.subjectHashKey)) {
    throw new Error(`subjectHashKey must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  if (deps.postPurchaseSigningKey && !isStrongSecret(deps.postPurchaseSigningKey)) {
    throw new Error(`postPurchaseSigningKey must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  if (deps.approvalSigningKey && !isStrongSecret(deps.approvalSigningKey)) {
    throw new Error(`approvalSigningKey must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  if (deps.shopifyAppSecret && !isStrongSecret(deps.shopifyAppSecret)) {
    throw new Error(`shopifyAppSecret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  if (deps.webhooks?.commerceReceiver && deps.webhooks.resolveCommerceWebhookTenant) {
    throw new Error(
      "Set webhooks.commerceReceiver or webhooks.resolveCommerceWebhookTenant, not both",
    );
  }
  if (deps.webhooks?.shopifyReceiver && deps.webhooks.resolveShopifyWebhookTenant) {
    throw new Error(
      "Set webhooks.shopifyReceiver or webhooks.resolveShopifyWebhookTenant, not both",
    );
  }
  const app = new Hono();
  const { snapshotCache } = withSnapshotCache(
    deps.snapshotCache === undefined
      ? { pool: deps.pool }
      : { pool: deps.pool, snapshotCache: deps.snapshotCache },
  );
  const telemetry = deps.telemetry ?? new ConvertTelemetry();
  // Snapshot invalidations and tenant lifecycle events (below) clear this at once instead of waiting out its TTL.
  const activeTenants = createActiveTenantCache({ snapshotCache });
  const approvals =
    deps.approvals ?? createHumanApprovalVerifier(deps.approvalSigningKey, { now: deps.now });
  const cachedDeps = { ...deps, snapshotCache, telemetry, activeTenants, approvals };
  app.use(
    "*",
    createTelemetryMiddleware(
      telemetry,
      (c) => routePath(c, -1),
      deps.onTelemetryLog ? { onLog: deps.onTelemetryLog } : {},
    ),
  );
  const shopify =
    deps.shopifyApiKey && deps.shopifyAppSecret
      ? { apiKey: deps.shopifyApiKey, appSecret: deps.shopifyAppSecret }
      : undefined;
  // Outermost on extension routes, so every response (rate limits and auth errors included) carries the CORS answer.
  if (shopify) {
    const cors = shopifyExtensionCors();
    for (const path of [
      ...SHOPIFY_CHECKOUT_EXTENSION_PATHS,
      ...SHOPIFY_POST_PURCHASE_EXTENSION_PATHS,
    ]) {
      app.use(path, cors);
    }
  }
  // Extension and survey routes are per-buyer: mark every response private before any rate limit, size limit or
  // auth middleware can answer early (400/401/403/413/429), and onError/notFound use storefrontNoStore as well.
  for (const path of ["/v1/checkout-blocks/*", "/v1/surveys/*", "/v1/post-purchase/*"]) {
    app.use(path, noStore);
  }
  for (const path of ["/v1/offers/*", "/v1/promos/*"]) {
    app.use(path, async (c, next) => {
      c.header("cache-control", NO_STORE_CACHE_CONTROL);
      await next();
    });
  }
  const limit = bodyLimit({
    maxSize: MAX_SIGNED_BODY_BYTES,
    onError: (c) => c.json({ error: "payload_too_large" }, 413, storefrontNoStore(c.req.path)),
  });
  const replayGuard = deps.dedupeReplays === false ? undefined : createReplayGuard();
  const signed = signedRequests({
    secrets: providerSecrets(deps),
    requireTimestamp: deps.requireTimestamp,
    toleranceSeconds: deps.timestampToleranceSeconds,
    dedupeReplays: deps.dedupeReplays,
    replayGuard,
    now: deps.now,
  });

  const checkoutAuth = shopifyCheckoutOrSignedRequests({
    signed,
    pool: deps.pool,
    shopify,
    now: deps.now,
  });
  const postPurchaseAuth = shopifyPostPurchaseOrSignedRequests({
    signed,
    pool: deps.pool,
    shopify,
    now: deps.now,
  });

  const commerceSigned = commerceSignedRequests({
    secrets: providerSecrets(deps),
    resolveCommerceTenant: deps.resolveCommerceTenant,
    // CHECKOUTBLOCKS1B always signs `<timestamp>.<body>`; never weaken replay protection.
    requireTimestamp: true,
    toleranceSeconds: deps.timestampToleranceSeconds,
    dedupeReplays: deps.dedupeReplays,
    replayGuard,
    now: deps.now,
  });

  app.get("/health", (c) => c.json({ status: "ok" }, 200, PROBE_HEADERS));
  app.get("/ready", async (c) =>
    (await databaseReady(deps.pool))
      ? c.json({ status: "ready" }, 200, PROBE_HEADERS)
      : c.json({ status: "unavailable" }, 503, PROBE_HEADERS),
  );

  // Process-wide counters span every tenant, so only a platform operator may read them.
  app.get("/v1/metrics", adminSession(deps.resolveAdminSession), (c) =>
    c.var.admin.allowedTenantIds !== "all"
      ? c.json({ error: "forbidden" }, 403, { "cache-control": "private, no-store" })
      : c.text(telemetry.toPrometheusText(), 200, {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "private, no-store",
        }),
  );

  let checkTenantRateLimit: TenantRateLimitCheck | undefined;
  if (deps.rateLimits !== false) {
    const hops = deps.rateLimits?.trustedProxyHops;
    if (
      hops !== undefined &&
      (!Number.isInteger(hops) || hops < 0 || hops > MAX_TRUSTED_PROXY_HOPS)
    ) {
      throw new RangeError(`trustedProxyHops must be an integer in 0..${MAX_TRUSTED_PROXY_HOPS}`);
    }
    const keyOptions = {
      trustProxy: deps.rateLimits?.trustProxy === true,
      ...(hops === undefined ? {} : { trustedProxyHops: hops }),
    };
    const routes = {
      "/v1/offers": deps.rateLimits?.offers ?? STOREFRONT_OFFERS_LIMIT,
      "/v1/promos": deps.rateLimits?.promos ?? STOREFRONT_PROMOS_LIMIT,
      "/v1/promos/impression": deps.rateLimits?.promos ?? STOREFRONT_PROMOS_LIMIT,
      "/v1/promos/leads": deps.rateLimits?.leads ?? STOREFRONT_LEADS_LIMIT,
      // The "/v1/surveys/*" label names the single storefront survey bucket shared by all survey POST
      // routes; HTTP request telemetry records the concrete matched template (e.g. /v1/surveys/submit).
      "/v1/surveys/*": deps.rateLimits?.surveys ?? STOREFRONT_SURVEYS_LIMIT,
    } as const;
    const tenantLimiters = new Map<string, TokenBucketLimiter>();
    for (const [route, config] of Object.entries(routes)) {
      tenantLimiters.set(route, new TokenBucketLimiter(config));
      // Pre-auth: IP-only key, never the spoofable tenant headers, and a generous budget for shared NATs.
      const preAuth = new TokenBucketLimiter({
        ...config,
        capacity: config.capacity * PRE_AUTH_BURST_MULTIPLIER,
        refillPerSecond: config.refillPerSecond * PRE_AUTH_BURST_MULTIPLIER,
      });
      app.post(
        route,
        createRateLimitMiddleware({
          limiter: preAuth,
          keyExtractor: (c) => clientRateLimitKey(c, keyOptions),
          onDecision: (_key, decision) =>
            telemetry.recordRateLimit({ route, allowed: decision.allowed }),
        }),
      );
    }
    checkTenantRateLimit = (c, route, tenantId) => {
      const limiter = tenantLimiters.get(route);
      if (!limiter) return undefined;
      const decision = limiter.consume(verifiedTenantRateLimitKey(c, tenantId, keyOptions));
      telemetry.recordRateLimit({ route: `${route}/tenant`, allowed: decision.allowed });
      c.header("X-RateLimit-Limit", String(decision.limit));
      c.header("X-RateLimit-Remaining", String(decision.remaining));
      c.header("X-RateLimit-Reset", String(decision.resetSeconds));
      if (decision.allowed) return undefined;
      c.header("Retry-After", String(decision.retryAfterSeconds));
      c.header("Cache-Control", "private, no-store");
      return c.json({ error: "rate_limited" }, 429);
    };
  }
  const routeDeps: ApiDeps = { ...deps, telemetry, checkTenantRateLimit };
  const limitedCachedDeps = { ...cachedDeps, checkTenantRateLimit };

  // `/v1/host` matches shopify.app.toml `redirect_urls`; `/` stays for existing callers.
  const lifecycle = hostLifecycleRoutes(deps, activeTenants, snapshotCache);
  app.route("/v1/host", lifecycle);
  app.route("/", lifecycle);
  // In Hono `/commerce-render/*` also matches `/commerce-render`; one registration keeps one replay claim.
  app.use("/v1/checkout-blocks/commerce-render/*", limit, commerceSigned);
  app.route("/v1/checkout-blocks/commerce-render", commerceCheckoutBlocksRoutes(cachedDeps));
  app.use("/v1/checkout-blocks/render", limit, checkoutAuth);
  app.use("/v1/checkout-blocks/event", limit, checkoutAuth);
  app.route("/v1/checkout-blocks", checkoutBlocksRoutes(cachedDeps));
  app.use("/v1/offers", limit);
  app.route("/v1/offers", offersRoutes(limitedCachedDeps));
  app.use("/v1/promos", limit);
  app.use("/v1/promos/impression", limit);
  app.route("/v1/promos", promosRoutes(limitedCachedDeps));
  app.route("/v1/promos", promoLeadsRoutes(routeDeps));
  app.use("/v1/post-purchase/*", limit, postPurchaseAuth);
  app.route("/v1/post-purchase", postPurchaseRoutes(deps));
  app.use("/v1/analytics/*", adminSession(deps.resolveAdminSession), limit);
  app.use("/v1/experiments/*", adminSession(deps.resolveAdminSession), limit);
  app.route("/v1/experiments", experimentRoutes(deps.pool, cachedDeps));
  app.get("/v1/surveys/summary", adminSession(deps.resolveAdminSession));
  app.route("/v1", analyticsRoutes(deps.pool));
  // The IP pre-auth bucket above covers every survey POST; each path then picks its signature scheme.
  for (const path of ["/v1/surveys/impression", "/v1/surveys/submit", "/v1/surveys/clarify"]) {
    app.post(path, limit, checkoutAuth);
  }
  for (const path of ["/v1/surveys/commerce-submit", "/v1/surveys/commerce-clarify"]) {
    app.post(path, limit, commerceSigned);
  }
  app.route("/v1/surveys", surveyRoutes(routeDeps));
  app.route("/v1/surveys", commerceSurveyRoutes(routeDeps));
  app.route("/", publicConfigRoutes());
  app.use(
    "/v1/config/*",
    adminSession(deps.resolveAdminSession),
    requireAdminScope("config:read"),
    bodyLimit({
      maxSize: MAX_CONFIG_BODY_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413, storefrontNoStore(c.req.path)),
    }),
  );
  app.route("/v1/config", configRoutes(deps.pool, cachedDeps));
  // Admin debug traces and the remote MCP server: authenticated, size-capped and never cached, errors included.
  for (const path of ["/v1/debug/*", "/v1/mcp/*"]) {
    app.use(
      path,
      adminSession(deps.resolveAdminSession),
      requireAdminScope("config:read"),
      bodyLimit({
        maxSize: MAX_CONFIG_BODY_BYTES,
        onError: (c) => c.json({ error: "payload_too_large" }, 413, storefrontNoStore(c.req.path)),
      }),
    );
  }
  app.route("/v1/debug", debugRoutes(deps));
  app.route("/v1/mcp", mcpRoutes(deps.pool, cachedDeps));
  app.use(
    "/v1/webhooks/*",
    bodyLimit({
      maxSize: MAX_WEBHOOK_BODY_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
  );
  app.route("/v1/webhooks", webhooksRoutes(deps, activeTenants, snapshotCache));

  // Never echo internal errors: they can quote SQL, hosts, or connection strings.
  app.onError((_error, c) =>
    c.json({ error: "internal_error" }, 500, storefrontNoStore(c.req.path)),
  );
  app.notFound((c) => c.json({ error: "not_found" }, 404, storefrontNoStore(c.req.path)));
  return app;
}
