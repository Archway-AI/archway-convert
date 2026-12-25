import type { ConvertHostPort, Secret } from "@archwayai/convert-host";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { every } from "hono/combine";
import { routePath } from "hono/route";
import type pg from "pg";
import { MAX_CONFIG_BODY_BYTES } from "@archwayai/convert-config";
import {
  adminSession,
  composeAlgPartitionedAdminResolvers,
  requireAdminScope,
  type AdminEnv,
  type AdminSessionResolver,
} from "./admin-auth.ts";
import { createHumanApprovalVerifier } from "./approval.ts";
import { createActiveTenantCache, withSnapshotCache } from "./cache.ts";
import type { Context, MiddlewareHandler } from "hono";
import {
  clientRateLimitKey,
  DEFAULT_ROUTE_RATE_LIMITS,
  MAX_TRUSTED_PROXY_HOPS,
  createRateLimitMiddleware,
  PRE_AUTH_BURST_MULTIPLIER,
  principalRateLimitKey,
  verifiedTenantRateLimitKey,
  type RouteRateLimits,
  STOREFRONT_LEADS_LIMIT,
  STOREFRONT_OFFERS_LIMIT,
  STOREFRONT_PROMOS_LIMIT,
  STOREFRONT_QUIZZES_LIMIT,
  STOREFRONT_SURVEYS_LIMIT,
  TokenBucketLimiter,
  type TokenBucketConfig,
} from "./rate-limit.ts";
import { storefrontCors } from "./storefront-cors.ts";
import { ConvertTelemetry, createTelemetryMiddleware } from "./telemetry.ts";
import { checkoutBlocksRoutes, commerceCheckoutBlocksRoutes } from "./routes/checkout-blocks.ts";
import {
  configRoutes,
  experimentRoutes,
  publicConfigRoutes,
  type ConfigRouteOptions,
} from "./routes/config.ts";
import { extensionRoutes } from "./routes/extensions.ts";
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
import {
  SHOPIFY_SHELL_BRIDGE_PREFIX,
  SHOPIFY_SHELL_SECURITY_HEADERS,
  shopifyShellBridgeRoutes,
} from "./routes/shopify-shell-bridge.ts";
import { promosRoutes } from "./routes/promos.ts";
import { hostedSurveyRoutes, type HostedSurveyDeps } from "./routes/hosted-surveys.ts";
import { quizzesRoutes, type QuizRouteDeps } from "./routes/quizzes.ts";
import { commerceSurveyRoutes, surveyRoutes } from "./routes/surveys.ts";
import { webhooksRoutes, type WebhooksConfig } from "./routes/webhooks.ts";
import {
  SHOPIFY_CHECKOUT_EXTENSION_PATHS,
  SHOPIFY_POST_PURCHASE_EXTENSION_PATHS,
  createShopifyAdminSessionResolver,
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
  type ReplayGuardOptions,
} from "./signature.ts";

export interface StorefrontSession {
  readonly tenantId: string;
  /** The verified token `sub`; storefront routes prefer it over any subject the request body names. */
  readonly subject?: string | undefined;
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
  /** Mounts the signed-link hosted survey pages under `/v1/surveys/hosted`; unset = never mounted (404). */
  readonly hostedSurveyDeps?: HostedSurveyDeps | undefined;
  /**
   * Mounts the guided-selling quiz routes under `/v1/quizzes`; unset = never mounted (404). Storefront session
   * auth, the per-tenant rate limit, the clock and the host port come from these `ApiDeps`.
   */
  readonly quizDeps?:
    | Pick<
        QuizRouteDeps,
        "resolveQuiz" | "resolveRuleset" | "resolveQuizWithRuleset" | "onQuizCompleted"
      >
    | undefined;
  /**
   * One key that signs and verifies CHECKOUTBLOCKS1 traffic for every tenant. Set exactly one of this and
   * `resolveProviderSecret`.
   */
  readonly providerSecret?: Secret | undefined;
  /** Per-tenant provider keys, selected by the `X-Archway-Tenant-Id` header the body must agree with. */
  readonly resolveProviderSecret?: ProviderSecretResolver | undefined;
  /** Reject a replayed signed request inside the timestamp window. Defaults to on; tests that resend bytes opt out. */
  readonly dedupeReplays?: boolean | undefined;
  /** Replay window caps (defaults: 50,000 live signatures, 4,096 per tenant). A full window answers 503. */
  readonly replayGuardLimits?: ReplayGuardOptions | undefined;
  /** Optional Commerce CHECKOUTBLOCKS1B resolver mapping `X-Archway-Client-Id` / `X-Archway-Org-Id` to tenant + secret. */
  readonly resolveCommerceTenant?: CommerceTenantResolver | undefined;
  /** Optional inbound host webhook receivers/resolvers for `POST /v1/webhooks/commerce` and `/v1/webhooks/shopify`. */
  readonly webhooks?: WebhooksConfig | undefined;
  /** Keys experiment bucketing, exposure hashes, and cart token hashes. */
  readonly subjectHashKey: Secret;
  /** Authenticates Config-as-Code admin bearer tokens and binds the audit actor and tenant scope. */
  readonly resolveAdminSession?: AdminSessionResolver | undefined;
  /**
   * Accepts embedded Shopify Admin App Bridge session tokens (HS256) as admin bearers bound to the shop's tenant.
   * Alongside `resolveAdminSession`, tokens are partitioned by JWT `alg`: RS256 to it, HS256 to Shopify.
   */
  readonly shopifyAdminSessionAuth?:
    | {
        readonly apiKey: string;
        readonly appSecret: Secret;
        readonly autoProvision?: boolean | undefined;
      }
    | undefined;
  /**
   * Verifies the flagship Shopify App's signed `/v1/host/shopify/shell/*` lifecycle calls (provision, uninstall,
   * redact-shop, redact-customer). Unset: every one of those paths is a 404.
   */
  readonly shopifyShellProvisioningSecret?: Secret | undefined;
  /**
   * Signs the storefront session tokens `POST /v1/host/shopify/shell/storefront-session` mints. Only read when the
   * shell bridge is mounted; unset there, that path answers 503.
   */
  readonly storefrontSessionSecret?: Secret | undefined;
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
        /** Per-tenant bucket for `/v1/quizzes` (GET and POST); the per-IP pre-auth bucket is 10x this. */
        readonly quizzes?: TokenBucketConfig | undefined;
        /** Buckets for every other route group; unset groups keep `DEFAULT_ROUTE_RATE_LIMITS`. */
        readonly routes?: RouteRateLimits | undefined;
      }
    | undefined;
  /**
   * How long a `/ready` answer is reused: healthy for 1,500 ms and unhealthy for 500 ms by default. A number sets both;
   * `0` probes on every request (concurrent probes still share one database round-trip).
   */
  readonly readyCacheTtlMs?: number | undefined;
}

const READY_TIMEOUT_MS = 2_000;
const READY_HEALTHY_TTL_MS = 1_500;
const READY_UNHEALTHY_TTL_MS = 500;
const READY_STATEMENT_TIMEOUT_MS = 1_000;
/** A 250-line cart is well under this; anything larger is refused before it is buffered or verified. */
export const MAX_SIGNED_BODY_BYTES = 256 * 1024;
export { MAX_CONFIG_BODY_BYTES };
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

const NO_STORE_CACHE_CONTROL = "private, no-store";
const API_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;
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
  if (/^\/v1\/host\/shopify\/shell(?:\/|$)/.test(path))
    return { ...SHOPIFY_SHELL_SECURITY_HEADERS };
  if (
    /^\/v1\/(?:config|debug|extensions|mcp|metrics|analytics|experiments)(?:\/|$)|^\/v1\/surveys\/summary(?:\/|$)/.test(
      path,
    )
  ) {
    return { ...ADMIN_ERROR_SECURITY_HEADERS };
  }
  return /^\/v1\/(?:offers|promos|checkout-blocks|surveys|post-purchase|quizzes)(?:\/|$)|^\/(?:v1\/host\/)?oauth(?:\/|$)/.test(
    path,
  )
    ? { "cache-control": NO_STORE_CACHE_CONTROL }
    : undefined;
}

/** Marks every response private, including those an inner auth or size middleware returns early. */
const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  setResponseHeaders(c, { "cache-control": NO_STORE_CACHE_CONTROL });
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

/** True once the database answered; false when it failed or `connect` returned only after `deadline`. */
async function probe(pool: pg.Pool, deadline: number): Promise<boolean> {
  const client = await pool.connect();
  if (Date.now() >= deadline) {
    client.release();
    return false;
  }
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

/** `promise`'s value, or `"timeout"` once `ms` elapse first. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One database probe at a time per app, its answer reused briefly so a probe flood costs one round-trip. The probe is
 * tracked until it settles, independently of each request's response deadline: a request that arrives while an
 * earlier probe is still connecting waits on that probe instead of checking out a second connection.
 */
function coalescedReadiness(pool: pg.Pool, ttlMs: number | undefined): () => Promise<boolean> {
  const healthyMs = ttlMs ?? READY_HEALTHY_TTL_MS;
  const unhealthyMs = ttlMs ?? READY_UNHEALTHY_TTL_MS;
  let cached: { readonly ready: boolean; readonly until: number } | undefined;
  let inFlightDbProbe: Promise<boolean> | undefined;
  const remember = (ready: boolean) => {
    cached = { ready, until: Date.now() + (ready ? healthyMs : unhealthyMs) };
  };
  return async () => {
    if (cached !== undefined && cached.until > Date.now()) return cached.ready;
    let current = inFlightDbProbe;
    if (current === undefined) {
      const started = probe(pool, Date.now() + READY_TIMEOUT_MS).catch(() => false);
      inFlightDbProbe = current = started;
      void started.then(remember).finally(() => {
        if (inFlightDbProbe === started) inFlightDbProbe = undefined;
      });
    }
    const ready = await within(current, READY_TIMEOUT_MS);
    if (ready !== "timeout") return ready;
    if (inFlightDbProbe === current) remember(false);
    return false;
  };
}

/** Sets response headers, rebuilding a response whose headers are immutable (such as `Response.redirect`). */
function setResponseHeaders(c: Context, headers: Readonly<Record<string, string>>): void {
  try {
    for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
  } catch {
    const copy = new Headers(c.res.headers);
    for (const [name, value] of Object.entries(headers)) copy.set(name, value);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: copy,
    });
  }
}

function adminResolver(deps: ApiDeps): AdminSessionResolver {
  const auth = deps.shopifyAdminSessionAuth;
  if (auth === undefined) {
    if (deps.resolveAdminSession === undefined) {
      throw new Error("A resolveAdminSession or shopifyAdminSessionAuth is required");
    }
    return deps.resolveAdminSession;
  }
  if (!isStrongSecret(auth.appSecret)) {
    throw new Error(`shopifyAdminSessionAuth.appSecret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  const shopify = createShopifyAdminSessionResolver({
    apiKey: auth.apiKey,
    appSecret: auth.appSecret,
    pool: deps.pool,
    now: deps.now,
    ...(auth.autoProvision === undefined ? {} : { autoProvision: auth.autoProvision }),
  });
  return deps.resolveAdminSession === undefined
    ? shopify
    : composeAlgPartitionedAdminResolvers({ oidc: deps.resolveAdminSession, shopify });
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
  if (deps.shopifyShellProvisioningSecret && !isStrongSecret(deps.shopifyShellProvisioningSecret)) {
    throw new Error(`shopifyShellProvisioningSecret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  if (deps.storefrontSessionSecret && !isStrongSecret(deps.storefrontSessionSecret)) {
    throw new Error(`storefrontSessionSecret must be at least ${MIN_SECRET_BYTES} bytes`);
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
  const resolveAdminSession = adminResolver(deps);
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
  app.use("*", async (c, next) => {
    await next();
    setResponseHeaders(c, API_SECURITY_HEADERS);
  });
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
  // Browser storefront routes: same credential-free model, outermost so preflights, errors and 429s carry CORS.
  // Optional mounts get CORS only when configured, so an unconfigured path stays a plain 404.
  const storefrontPost = storefrontCors("POST, OPTIONS");
  const storefrontGetPost = storefrontCors("GET, POST, OPTIONS");
  const storefrontCorsMounts: Array<[string, MiddlewareHandler]> = [
    ["/v1/offers", storefrontPost],
    ["/v1/offers/*", storefrontPost],
    ["/v1/promos", storefrontPost],
    ["/v1/promos/*", storefrontPost],
  ];
  if (deps.quizDeps !== undefined) {
    // `GET /v1/quizzes/:quizKey` serves the quiz definition to the browser, so GET is allowed too.
    storefrontCorsMounts.push(
      ["/v1/quizzes", storefrontGetPost],
      ["/v1/quizzes/*", storefrontGetPost],
    );
  }
  if (deps.hostedSurveyDeps !== undefined) {
    storefrontCorsMounts.push(
      ["/v1/surveys/hosted", storefrontGetPost],
      ["/v1/surveys/hosted/*", storefrontGetPost],
    );
  }
  for (const [path, cors] of storefrontCorsMounts) app.use(path, cors);
  // Extension and survey routes are per-buyer: mark every response private before any rate limit, size limit or
  // auth middleware can answer early (400/401/403/413/429), and onError/notFound use storefrontNoStore as well.
  for (const path of ["/v1/checkout-blocks/*", "/v1/surveys/*", "/v1/post-purchase/*"]) {
    app.use(path, noStore);
  }
  for (const path of ["/v1/offers/*", "/v1/promos/*"]) {
    app.use(path, noStore);
  }
  if (deps.quizDeps !== undefined) app.use("/v1/quizzes/*", noStore);
  const limit = bodyLimit({
    maxSize: MAX_SIGNED_BODY_BYTES,
    onError: (c) => c.json({ error: "payload_too_large" }, 413, storefrontNoStore(c.req.path)),
  });
  const replayGuard =
    deps.dedupeReplays === false ? undefined : createReplayGuard(deps.replayGuardLimits);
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

  let checkTenantRateLimit: TenantRateLimitCheck | undefined;
  const preAuthLimits = new Map<keyof RouteRateLimits, MiddlewareHandler>();
  const principalLimits = new Map<keyof RouteRateLimits, MiddlewareHandler<AdminEnv>>();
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
    // Quizzes serve GET and POST, and are mounted only when configured so an unconfigured path stays a plain 404.
    const quizzes = deps.rateLimits?.quizzes ?? STOREFRONT_QUIZZES_LIMIT;
    tenantLimiters.set("/v1/quizzes", new TokenBucketLimiter(quizzes));
    if (deps.quizDeps !== undefined) {
      app.use(
        "/v1/quizzes/*",
        createRateLimitMiddleware({
          limiter: new TokenBucketLimiter({
            ...quizzes,
            capacity: quizzes.capacity * PRE_AUTH_BURST_MULTIPLIER,
            refillPerSecond: quizzes.refillPerSecond * PRE_AUTH_BURST_MULTIPLIER,
          }),
          keyExtractor: (c) => clientRateLimitKey(c, keyOptions),
          onDecision: (_key, decision) =>
            telemetry.recordRateLimit({ route: "/v1/quizzes", allowed: decision.allowed }),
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
    const configured = deps.rateLimits?.routes ?? {};
    const configFor = (group: keyof RouteRateLimits): TokenBucketConfig =>
      configured[group] ?? DEFAULT_ROUTE_RATE_LIMITS[group];
    for (const group of [
      "ready",
      "checkoutBlocks",
      "commerceRender",
      "postPurchase",
      "oauth",
      "webhooks",
      "shopifyShell",
      "adminPreAuth",
    ] as const) {
      preAuthLimits.set(
        group,
        createRateLimitMiddleware({
          limiter: new TokenBucketLimiter(configFor(group)),
          keyExtractor: (c) => clientRateLimitKey(c, keyOptions),
          onDecision: (_key, decision) =>
            telemetry.recordRateLimit({ route: group, allowed: decision.allowed }),
        }),
      );
    }
    for (const group of ["adminPrincipal", "debugTrace"] as const) {
      principalLimits.set(
        group,
        createRateLimitMiddleware({
          limiter: new TokenBucketLimiter(configFor(group)),
          keyExtractor: (c) => principalRateLimitKey((c as Context<AdminEnv>).var.admin.actor),
          onDecision: (_key, decision) =>
            telemetry.recordRateLimit({ route: group, allowed: decision.allowed }),
        }),
      );
    }
  }
  const passThrough: MiddlewareHandler = (_c, next) => next();
  const preAuth = (group: keyof RouteRateLimits): MiddlewareHandler =>
    preAuthLimits.get(group) ?? passThrough;
  const perPrincipal = (group: keyof RouteRateLimits): MiddlewareHandler<AdminEnv> =>
    principalLimits.get(group) ?? passThrough;
  const admin = (): MiddlewareHandler<AdminEnv> =>
    every(adminSession(resolveAdminSession), perPrincipal("adminPrincipal"));
  const routeDeps: ApiDeps = { ...deps, telemetry, checkTenantRateLimit };
  const limitedCachedDeps = { ...cachedDeps, checkTenantRateLimit };

  const ready = coalescedReadiness(deps.pool, deps.readyCacheTtlMs);
  app.get("/health", (c) => c.json({ status: "ok" }, 200, PROBE_HEADERS));
  app.get("/ready", preAuth("ready"), async (c) =>
    (await ready())
      ? c.json({ status: "ready" }, 200, PROBE_HEADERS)
      : c.json({ status: "unavailable" }, 503, PROBE_HEADERS),
  );

  for (const path of [
    "/v1/metrics",
    "/v1/analytics/*",
    "/v1/experiments/*",
    "/v1/surveys/summary",
    "/v1/config/*",
    "/v1/extensions/*",
    "/v1/debug/*",
    "/v1/mcp/*",
  ]) {
    app.use(path, preAuth("adminPreAuth"));
  }

  // Process-wide counters span every tenant, so only a platform operator may read them.
  app.get("/v1/metrics", admin(), (c) =>
    c.var.admin.allowedTenantIds !== "all"
      ? c.json({ error: "forbidden" }, 403, { "cache-control": "private, no-store" })
      : c.text(telemetry.toPrometheusText(), 200, {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "private, no-store",
        }),
  );

  // `/v1/host` matches shopify.app.toml `redirect_urls`; `/` stays for existing callers.
  for (const path of ["/v1/host/oauth/*", "/oauth/*"]) {
    app.use(path, preAuth("oauth"));
  }
  const lifecycle = hostLifecycleRoutes(deps, activeTenants, snapshotCache);
  app.route("/v1/host", lifecycle);
  app.route("/", lifecycle);
  // Signed S2S lifecycle bridge for the flagship Shopify App. Unconfigured: never mounted, so every path is a 404.
  if (deps.shopifyShellProvisioningSecret !== undefined) {
    app.route(
      SHOPIFY_SHELL_BRIDGE_PREFIX,
      shopifyShellBridgeRoutes({
        pool: deps.pool,
        secret: deps.shopifyShellProvisioningSecret,
        hostPort: deps.hostPort,
        subjectHashKey: deps.subjectHashKey,
        activeTenants,
        snapshotCache,
        telemetry,
        toleranceSeconds: deps.timestampToleranceSeconds,
        dedupeReplays: deps.dedupeReplays,
        rateLimit: preAuth("shopifyShell"),
        now: deps.now,
        storefrontSessionSecret: deps.storefrontSessionSecret,
      }),
    );
  }
  // Exact signed mounts: an unknown subpath is a plain 404 that never consumes a replay claim or gets signed.
  for (const path of [
    "/v1/checkout-blocks/commerce-render",
    "/v1/checkout-blocks/commerce-render/blocks/:blockKey",
  ]) {
    app.post(path, preAuth("commerceRender"), limit, commerceSigned);
  }
  app.route("/v1/checkout-blocks/commerce-render", commerceCheckoutBlocksRoutes(cachedDeps));
  for (const path of ["/v1/checkout-blocks/render", "/v1/checkout-blocks/event"]) {
    app.post(path, preAuth("checkoutBlocks"), limit, checkoutAuth);
  }
  app.route("/v1/checkout-blocks", checkoutBlocksRoutes(cachedDeps));
  app.use("/v1/offers", limit);
  app.route("/v1/offers", offersRoutes(limitedCachedDeps));
  app.use("/v1/promos", limit);
  app.use("/v1/promos/impression", limit);
  app.route("/v1/promos", promosRoutes(limitedCachedDeps));
  app.route("/v1/promos", promoLeadsRoutes(routeDeps));
  for (const path of ["/v1/post-purchase/offer", "/v1/post-purchase/sign-changeset"]) {
    app.post(path, preAuth("postPurchase"), limit, postPurchaseAuth);
  }
  app.route("/v1/post-purchase", postPurchaseRoutes(deps));
  app.use("/v1/analytics/*", admin(), limit);
  app.use("/v1/experiments/*", admin(), limit);
  app.route("/v1/experiments", experimentRoutes(deps.pool, cachedDeps));
  app.get("/v1/surveys/summary", admin());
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
  if (deps.hostedSurveyDeps !== undefined) {
    app.use("/v1/surveys/hosted/*", limit);
    app.route("/v1", hostedSurveyRoutes(deps.hostedSurveyDeps));
  }
  if (deps.quizDeps !== undefined) {
    app.use("/v1/quizzes/*", limit);
    app.route("/v1/quizzes", quizzesRoutes({ ...routeDeps, ...deps.quizDeps }));
  }
  app.route("/", publicConfigRoutes());
  app.use(
    "/v1/config/*",
    admin(),
    requireAdminScope("config:read"),
    bodyLimit({
      maxSize: MAX_CONFIG_BODY_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413, storefrontNoStore(c.req.path)),
    }),
  );
  app.route("/v1/config", configRoutes(deps.pool, cachedDeps));
  app.use(
    "/v1/extensions/*",
    admin(),
    bodyLimit({
      maxSize: MAX_CONFIG_BODY_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413, storefrontNoStore(c.req.path)),
    }),
  );
  app.route("/v1/extensions", extensionRoutes(deps.pool, cachedDeps));
  // Admin debug traces and the remote MCP server: authenticated, size-capped and never cached, errors included.
  for (const path of ["/v1/debug/*", "/v1/mcp/*"]) {
    app.use(
      path,
      admin(),
      requireAdminScope("config:read"),
      bodyLimit({
        maxSize: MAX_CONFIG_BODY_BYTES,
        onError: (c) => c.json({ error: "payload_too_large" }, 413, storefrontNoStore(c.req.path)),
      }),
    );
  }
  app.post("/v1/debug/trace-offer", perPrincipal("debugTrace"));
  app.route("/v1/debug", debugRoutes(deps));
  app.route("/v1/mcp", mcpRoutes(deps.pool, cachedDeps));
  app.use(
    "/v1/webhooks/*",
    preAuth("webhooks"),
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
