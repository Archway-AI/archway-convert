import { pathToFileURL } from "node:url";
import { migrate, withTenantTransaction } from "@archwayai/convert-db";
import {
  createShopifyShellCatalogHostPort,
  HostPortError,
  wrapHostPortWithShadowFence,
  type ConvertHostPort,
} from "@archwayai/convert-host";
import pg from "pg";
import { createApp, type ApiDeps } from "../app.ts";
import {
  createTenantSnapshotCache,
  startSnapshotInvalidationListener,
  type SnapshotInvalidationHandle,
  type WorkspaceSnapshot,
} from "../cache.ts";
import { createShadowLeadSender } from "../routes/promo-leads.ts";
import { createSignedStorefrontSessionResolver } from "../storefront-auth.ts";
import { serveApi } from "../server.ts";
import { ConvertTelemetry } from "../telemetry.ts";
import { parseRuntimeEnv, type RuntimeConfig } from "./env.ts";
import { createPgHostedSurveyDeps } from "./hosted-survey-pg.ts";
import { createPgQuizDeps } from "./quiz-pg.ts";
import { bindInstalledCommerceHost } from "./commerce.ts";
import { createShellOrderLookup } from "./shell-order-lookup.ts";

const unboundHost: ConvertHostPort = {
  async writeOrderMetafield() {
    return { status: "failed", reason: "no_token" };
  },
  async resolveCatalogVariants() {
    throw new HostPortError("no_token");
  },
  async confirmOrderOwnership() {
    return "unavailable";
  },
  async emitAnalyticsEvent() {
    throw new HostPortError("refused");
  },
};

/** Server-side caps so a stuck client or runaway query cannot hold a pooled connection or its locks. */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 15_000;
export const STATEMENT_TIMEOUT_MS = 30_000;
export const SHUTDOWN_GRACE_MS = 10_000;

export async function withRuntimePool<T>(
  config: RuntimeConfig,
  start: (pool: pg.Pool) => Promise<{ handle: T; drain: () => Promise<void> }>,
) {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.pgPoolMax,
    connectionTimeoutMillis: 5000,
    idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });
  pool.on("error", () =>
    console.error(JSON.stringify({ ok: false, error: "idle_connection_error" })),
  );
  try {
    if (config.runMigrations) await migrate(pool);
    const { handle, drain } = await start(pool);
    let closing: Promise<void> | undefined;
    async function shutdown() {
      try {
        await drain();
      } finally {
        await pool.end();
      }
    }
    return {
      handle,
      pool,
      close: () =>
        (closing ??= shutdown().catch(() => {
          throw new Error("Runtime shutdown failed");
        })),
    };
  } catch {
    await pool.end().catch(() => undefined);
    throw new Error("Runtime startup failed");
  }
}

export async function bootConvertApiServer(
  env: Record<string, string | undefined>,
  overrides: Partial<
    Pick<ApiDeps, "hostPort" | "oauthHandler" | "webhooks" | "reconcileFunctions">
  > = {},
) {
  if (
    env.NODE_ENV === "production" &&
    !overrides.hostPort &&
    env.CONVERT_ALLOW_UNBOUND_HOST !== "true" &&
    env.COMMERCE_HOST_ORIGIN === undefined &&
    env.CONVERT_SHOPIFY_CATALOG_BRIDGE_URL === undefined
  ) {
    throw new Error(
      "Production startup requires a bound hostPort (or explicit CONVERT_ALLOW_UNBOUND_HOST=true)",
    );
  }
  const config = parseRuntimeEnv(env);
  const hasCatalogBridge =
    config.shopifyCatalogBridgeUrl !== undefined &&
    config.shopifyShellProvisioningSecret !== undefined;
  if (
    env.NODE_ENV === "production" &&
    !overrides.hostPort &&
    !hasCatalogBridge &&
    !config.commerceHost &&
    env.CONVERT_ALLOW_UNBOUND_HOST !== "true"
  ) {
    throw new Error(
      "Production startup requires a bound hostPort (or explicit CONVERT_ALLOW_UNBOUND_HOST=true)",
    );
  }
  const { commerce, shopify, shopifyShellProvisioningSecret } = config;
  const runtime = await withRuntimePool(config, async (pool) => {
    // The Archway Shopify app holds the store's access, so it answers for orders and catalog when configured.
    // Both the full SHOPIFY binding (`SHOPIFY_APP_ORIGIN`) and the catalog-only bridge (`CONVERT_SHOPIFY_CATALOG_BRIDGE_URL`)
    // point at that same Shopify shell app origin, so order ownership verification works in both configurations.
    const orderLookupOrigin = shopify?.appOrigin ?? config.shopifyCatalogBridgeUrl;
    const orderLookupHostPort: ConvertHostPort =
      orderLookupOrigin !== undefined && shopifyShellProvisioningSecret !== undefined
        ? {
            ...unboundHost,
            confirmOrderOwnership: createShellOrderLookup({
              pool,
              appOrigin: orderLookupOrigin,
              secret: shopifyShellProvisioningSecret,
            }),
          }
        : unboundHost;
    const defaultHostPort: ConvertHostPort =
      config.shopifyCatalogBridgeUrl !== undefined && shopifyShellProvisioningSecret !== undefined
        ? createShopifyShellCatalogHostPort({
            bridgeOrigin: config.shopifyCatalogBridgeUrl,
            secret: shopifyShellProvisioningSecret,
            resolveShopDomain: (tenantId) =>
              withTenantTransaction(
                pool,
                tenantId,
                async (client) => {
                  const { rows } = await client.query<{ shop_domain: string | null }>(
                    `select shop_domain
                       from convert.host_connections
                      where tenant_id = $1 and host = 'shopify' and status = 'active'
                      limit 1`,
                    [tenantId],
                  );
                  const domain = rows[0]?.shop_domain?.trim().toLowerCase();
                  return domain || undefined;
                },
                { readOnly: true, statementTimeoutMs: 1_000 },
              ),
            fallback: orderLookupHostPort,
          })
        : orderLookupHostPort;
    const installed = await bindInstalledCommerceHost(pool, config);
    const baseHostPort = overrides.hostPort ?? installed?.hostPort ?? defaultHostPort;
    const hostPort = config.shadowMode
      ? wrapHostPortWithShadowFence(baseHostPort, { sinkUrl: config.shadowSinkUrl })
      : baseHostPort;
    const telemetry = config.snapshotListenEnabled ? new ConvertTelemetry() : undefined;
    const snapshotCache = config.snapshotListenEnabled
      ? createTenantSnapshotCache<WorkspaceSnapshot>({
          ttlMs: Math.max(config.snapshotProbeTtlMs * 5, 300_000),
        })
      : undefined;
    const snapshotListener: SnapshotInvalidationHandle | undefined =
      config.snapshotListenEnabled && snapshotCache
        ? await startSnapshotInvalidationListener({
            pool,
            connectionString: config.snapshotListenDatabaseUrl ?? config.databaseUrl,
            cache: snapshotCache,
            safetyProbeTtlMs: config.snapshotProbeTtlMs,
            telemetry,
          })
        : undefined;
    try {
      const app = createApp({
        pool,
        hostPort,
        ...(snapshotCache ? { snapshotCache } : {}),
        ...(telemetry ? { telemetry } : {}),
        subjectHashKey: config.subjectHashKey,
        ...(config.postPurchaseSigningKey
          ? { postPurchaseSigningKey: config.postPurchaseSigningKey }
          : {}),
        ...(config.approvalSigningKey ? { approvalSigningKey: config.approvalSigningKey } : {}),
        mcpAllowedOrigins: config.mcpAllowedOrigins,
        ...(config.shopify
          ? { shopifyApiKey: config.shopify.apiKey, shopifyAppSecret: config.shopify.appSecret }
          : {}),
        ...(config.storefrontSessionSecret
          ? {
              resolveStorefrontSession: createSignedStorefrontSessionResolver({
                secret: config.storefrontSessionSecret,
                previousSecrets: config.storefrontSessionPreviousSecrets,
              }),
            }
          : {}),
        resolveLeadWebhookTarget: config.resolveLeadWebhookTarget,
        ...(config.shadowMode
          ? {
              shadowMode: true,
              shadowSinkUrl: config.shadowSinkUrl,
              sendLead: createShadowLeadSender({ sinkUrl: config.shadowSinkUrl }),
            }
          : {}),
        oauthHandler: overrides.oauthHandler,
        reconcileFunctions: overrides.reconcileFunctions,
        ...(config.resolveProviderSecret
          ? { resolveProviderSecret: config.resolveProviderSecret }
          : { providerSecret: config.providerSecret }),
        ...(config.resolveAdminSession ? { resolveAdminSession: config.resolveAdminSession } : {}),
        ...(config.shopifyAdminSessionAuth
          ? { shopifyAdminSessionAuth: config.shopifyAdminSessionAuth }
          : {}),
        ...(config.shopifyShellProvisioningSecret
          ? {
              shopifyShellProvisioningSecret: config.shopifyShellProvisioningSecret,
              storefrontSessionSecret: config.storefrontSessionSecret,
            }
          : {}),
        // Opt-in storefront surfaces: unset flags leave them unmounted, so every path stays a 404.
        ...(config.enableHostedSurveys && config.hostedSurveySigningSecret
          ? {
              hostedSurveyDeps: createPgHostedSurveyDeps({
                pool,
                signingKey: config.hostedSurveySigningSecret.reveal(),
              }),
            }
          : {}),
        ...(config.enableQuizzes
          ? {
              quizDeps: createPgQuizDeps({
                pool,
                ...(snapshotCache ? { snapshotCache } : {}),
                ...(telemetry ? { telemetry } : {}),
              }),
            }
          : {}),
        renderTimeoutMs: config.renderTimeoutMs,
        rateLimits: { trustedProxyHops: config.trustedProxyHops },
        resolveCommerceTenant:
          commerce &&
          (({ clientId, orgId }) =>
            clientId === commerce.clientId && orgId?.toLowerCase() === commerce.orgId
              ? { tenantId: commerce.orgId, secret: commerce.clientSecret }
              : null),
        webhooks: installed
          ? { ...overrides.webhooks, commerceReceiver: installed.commerceReceiver }
          : !commerce || overrides.webhooks?.commerceReceiver
            ? overrides.webhooks
            : {
                ...overrides.webhooks,
                resolveCommerceWebhookTenant: ({ shopDomain }) =>
                  shopDomain === commerce.shopDomain
                    ? {
                        tenantId: commerce.orgId,
                        secret: commerce.clientSecret,
                        proof: "signature",
                      }
                    : null,
              },
      });
      const handle = await serveApi(app, { hostname: config.host, port: config.port });
      return {
        handle,
        drain: async () => {
          try {
            await handle.close();
          } finally {
            await snapshotListener?.close();
          }
        },
      };
    } catch (error) {
      await snapshotListener?.close().catch(() => {});
      throw error;
    }
  });
  return { server: runtime.handle, pool: runtime.pool, close: runtime.close };
}

/** Logs only the error class and code, never a message that could carry a URL or credential. */
function redactedFailure(service: string, error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    ok: false,
    service,
    errorName: error instanceof Error ? error.name : "UnknownError",
    errorCode: typeof code === "string" || typeof code === "number" ? code : null,
  };
}

export function runService(
  service: "convert-api" | "convert-worker",
  boot: () => Promise<{ close: () => Promise<void>; address?: { host: string; port: number } }>,
) {
  function fail(error?: unknown) {
    process.exitCode = 1;
    console.error(JSON.stringify(redactedFailure(service, error)));
  }
  void boot()
    .then(({ close, address }) => {
      let stopping = false;
      const shutdown = () => {
        if (stopping) return;
        stopping = true;
        const grace = setTimeout(() => {
          console.error(JSON.stringify({ ok: false, service, error: "shutdown_timeout" }));
          process.exit(1);
        }, SHUTDOWN_GRACE_MS);
        grace.unref();
        void close()
          .catch(fail)
          .finally(() => clearTimeout(grace));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      console.log(JSON.stringify({ ok: true, service, ...address }));
    })
    .catch(fail);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runService("convert-api", async () => {
    const { server, close } = await bootConvertApiServer(process.env);
    return { close, address: { host: process.env.HOST ?? "127.0.0.1", port: server.port } };
  });
}
