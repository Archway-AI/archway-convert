import type { ConvertHostPort, Secret } from "@archwayai/convert-host";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { routePath } from "hono/route";
import type pg from "pg";
import { adminSession, type AdminSessionResolver } from "./admin-auth.ts";
import { withSnapshotCache } from "./cache.ts";
import {
  createRateLimitMiddleware,
  createStorefrontRateLimitKey,
  STOREFRONT_LEADS_LIMIT,
  STOREFRONT_OFFERS_LIMIT,
  STOREFRONT_PROMOS_LIMIT,
  STOREFRONT_SURVEYS_LIMIT,
  TokenBucketLimiter,
  type TokenBucketConfig,
} from "./rate-limit.ts";
import { ConvertTelemetry, createTelemetryMiddleware } from "./telemetry.ts";
import { checkoutBlocksRoutes, commerceCheckoutBlocksRoutes } from "./routes/checkout-blocks.ts";
import { configRoutes, experimentRoutes, type ConfigRouteOptions } from "./routes/config.ts";
import { hostLifecycleRoutes, type HostLifecycleDeps } from "./routes/host-lifecycle.ts";
import {
  promoLeadsRoutes,
  type PinnedHttpsSender,
  type PromoLeadTargetResolver,
} from "./routes/promo-leads.ts";
import { analyticsRoutes } from "./routes/analytics.ts";
import { offersRoutes } from "./routes/offers.ts";
import { postPurchaseRoutes } from "./routes/post-purchase.ts";
import { promosRoutes } from "./routes/promos.ts";
import { surveyRoutes } from "./routes/surveys.ts";
import { webhooksRoutes, type WebhooksConfig } from "./routes/webhooks.ts";
import {
  commerceSignedRequests,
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

export interface ApiDeps extends ConfigRouteOptions, HostLifecycleDeps {
  readonly resolveLeadWebhookTarget?: PromoLeadTargetResolver | undefined;
  readonly sendLead?: PinnedHttpsSender | undefined;
  readonly shopifyAppSecret?: Secret;
  readonly shopifyApiKey?: string;
  readonly postPurchaseSigningKey?: Secret;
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
        readonly trustProxy?: boolean | undefined;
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
export const MAX_CONFIG_BODY_BYTES = 1024 * 1024;
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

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
  // One cache shared by every route and by the config-change invalidation hooks.
  const { snapshotCache } = withSnapshotCache(
    deps.snapshotCache === undefined
      ? { pool: deps.pool }
      : { pool: deps.pool, snapshotCache: deps.snapshotCache },
  );
  const cachedDeps = { ...deps, snapshotCache };
  const telemetry = deps.telemetry ?? new ConvertTelemetry();
  app.use(
    "*",
    createTelemetryMiddleware(
      telemetry,
      (c) => routePath(c, -1),
      deps.onTelemetryLog ? { onLog: deps.onTelemetryLog } : {},
    ),
  );
  const limit = bodyLimit({
    maxSize: MAX_SIGNED_BODY_BYTES,
    onError: (c) => c.json({ error: "payload_too_large" }, 413),
  });
  const signed = signedRequests({
    secrets: providerSecrets(deps),
    requireTimestamp: deps.requireTimestamp,
    toleranceSeconds: deps.timestampToleranceSeconds,
    now: deps.now,
  });

  const commerceSigned = commerceSignedRequests({
    secrets: providerSecrets(deps),
    resolveCommerceTenant: deps.resolveCommerceTenant,
    // CHECKOUTBLOCKS1B always signs `<timestamp>.<body>`; never weaken replay protection.
    requireTimestamp: true,
    toleranceSeconds: deps.timestampToleranceSeconds,
    now: deps.now,
  });

  app.get("/health", (c) => c.json({ status: "ok" }, 200));
  app.get("/ready", async (c) =>
    (await databaseReady(deps.pool))
      ? c.json({ status: "ready" }, 200)
      : c.json({ status: "unavailable" }, 503),
  );

  app.get("/v1/metrics", adminSession(deps.resolveAdminSession), (c) =>
    c.text(telemetry.toPrometheusText(), 200, {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "cache-control": "private, no-store",
    }),
  );

  if (deps.rateLimits !== false) {
    const keyExtractor = createStorefrontRateLimitKey({
      trustProxy: deps.rateLimits?.trustProxy === true,
    });
    const limited = (route: string, config: TokenBucketConfig) =>
      createRateLimitMiddleware({
        limiter: new TokenBucketLimiter(config),
        keyExtractor,
        onDecision: (_key, decision) =>
          telemetry.recordRateLimit({ route, allowed: decision.allowed }),
      });
    // Hono matches these paths exactly: `/v1/promos` never double-counts `/v1/promos/leads`.
    app.post(
      "/v1/offers",
      limited("/v1/offers", deps.rateLimits?.offers ?? STOREFRONT_OFFERS_LIMIT),
    );
    app.post(
      "/v1/promos",
      limited("/v1/promos", deps.rateLimits?.promos ?? STOREFRONT_PROMOS_LIMIT),
    );
    app.post(
      "/v1/promos/impression",
      limited("/v1/promos/impression", deps.rateLimits?.promos ?? STOREFRONT_PROMOS_LIMIT),
    );
    app.post(
      "/v1/promos/leads",
      limited("/v1/promos/leads", deps.rateLimits?.leads ?? STOREFRONT_LEADS_LIMIT),
    );
    // The "/v1/surveys/*" label names the single storefront survey bucket shared by all survey POST
    // routes; HTTP request telemetry records the concrete matched template (e.g. /v1/surveys/submit).
    app.post(
      "/v1/surveys/*",
      limited("/v1/surveys/*", deps.rateLimits?.surveys ?? STOREFRONT_SURVEYS_LIMIT),
    );
  }

  app.route("/", hostLifecycleRoutes(deps));
  app.use("/v1/checkout-blocks/commerce-render", limit, commerceSigned);
  app.route("/v1/checkout-blocks/commerce-render", commerceCheckoutBlocksRoutes(cachedDeps));
  app.use("/v1/checkout-blocks/render", limit, signed);
  app.use("/v1/checkout-blocks/event", limit, signed);
  app.route("/v1/checkout-blocks", checkoutBlocksRoutes(cachedDeps));
  app.use("/v1/offers", limit);
  app.route("/v1/offers", offersRoutes(cachedDeps));
  app.use("/v1/promos", limit);
  app.use("/v1/promos/impression", limit);
  app.route("/v1/promos", promosRoutes(cachedDeps));
  app.route("/v1/promos", promoLeadsRoutes(deps));
  app.use("/v1/post-purchase/*", limit, signed);
  app.route("/v1/post-purchase", postPurchaseRoutes(deps));
  app.use("/v1/analytics/*", adminSession(deps.resolveAdminSession), limit);
  app.use("/v1/experiments/*", adminSession(deps.resolveAdminSession), limit);
  app.route("/v1/experiments", experimentRoutes(deps.pool, cachedDeps));
  app.get("/v1/surveys/summary", adminSession(deps.resolveAdminSession));
  app.route("/v1", analyticsRoutes(deps.pool));
  app.post("/v1/surveys/*", limit, signed);
  app.route("/v1/surveys", surveyRoutes(deps));
  app.use(
    "/v1/config/*",
    adminSession(deps.resolveAdminSession),
    bodyLimit({
      maxSize: MAX_CONFIG_BODY_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
  );
  app.route("/v1/config", configRoutes(deps.pool, cachedDeps));
  app.use(
    "/v1/webhooks/*",
    bodyLimit({
      maxSize: MAX_WEBHOOK_BODY_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
  );
  app.route("/v1/webhooks", webhooksRoutes(deps));

  // Never echo internal errors: they can quote SQL, hosts, or connection strings.
  app.onError((_error, c) => c.json({ error: "internal_error" }, 500));
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  return app;
}
