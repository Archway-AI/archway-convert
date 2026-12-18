import { pathToFileURL } from "node:url";
import { migrate } from "@archwayai/convert-db";
import { HostPortError, type ConvertHostPort } from "@archwayai/convert-host";
import pg from "pg";
import { createApp, type ApiDeps } from "../app.ts";
import { createSignedStorefrontSessionResolver } from "../storefront-auth.ts";
import { serveApi } from "../server.ts";
import { parseRuntimeEnv, type RuntimeConfig } from "./env.ts";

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

export async function withRuntimePool<T>(
  config: RuntimeConfig,
  start: (pool: pg.Pool) => Promise<{ handle: T; drain: () => Promise<void> }>,
) {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.pgPoolMax,
    connectionTimeoutMillis: 5000,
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
  const config = parseRuntimeEnv(env);
  const { commerce } = config;
  const runtime = await withRuntimePool(config, async (pool) => {
    const app = createApp({
      pool,
      hostPort: overrides.hostPort ?? unboundHost,
      subjectHashKey: config.subjectHashKey,
      ...(config.storefrontSessionSecret
        ? {
            resolveStorefrontSession: createSignedStorefrontSessionResolver({
              secret: config.storefrontSessionSecret,
              previousSecrets: config.storefrontSessionPreviousSecrets,
            }),
          }
        : {}),
      resolveLeadWebhookTarget: config.resolveLeadWebhookTarget,
      oauthHandler: overrides.oauthHandler,
      reconcileFunctions: overrides.reconcileFunctions,
      providerSecret: config.providerSecret,
      resolveAdminSession: config.resolveAdminSession,
      renderTimeoutMs: config.renderTimeoutMs,
      rateLimits: { trustedProxyHops: config.trustedProxyHops },
      resolveCommerceTenant:
        commerce &&
        (({ clientId, orgId }) =>
          clientId === commerce.clientId && orgId?.toLowerCase() === commerce.orgId
            ? { tenantId: commerce.orgId, secret: commerce.clientSecret }
            : null),
      webhooks:
        !commerce || overrides.webhooks?.commerceReceiver
          ? overrides.webhooks
          : {
              ...overrides.webhooks,
              resolveCommerceWebhookTenant: ({ shopDomain }) =>
                shopDomain === commerce.shopDomain
                  ? { tenantId: commerce.orgId, secret: commerce.clientSecret, proof: "signature" }
                  : null,
            },
    });
    const handle = await serveApi(app, { hostname: config.host, port: config.port });
    return { handle, drain: () => handle.close() };
  });
  return { server: runtime.handle, pool: runtime.pool, close: runtime.close };
}

export function runService(
  service: "convert-api" | "convert-worker",
  boot: () => Promise<{ close: () => Promise<void>; address?: { host: string; port: number } }>,
) {
  function fail() {
    process.exitCode = 1;
    console.error(JSON.stringify({ ok: false, service }));
  }
  void boot()
    .then(({ close, address }) => {
      const shutdown = () => {
        void close().catch(fail);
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
