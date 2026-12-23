import {
  createConvertOAuthHandler,
  createConvertWebhookBridge,
  createFetchRouter,
  createHostKitPort,
  createShopifyFunctionsReconciler,
  SHOPIFY_ADMIN_API_VERSION,
  shopifyHost,
  type AdminGraphql,
  type ConvertHostPort,
  type ConvertOAuthHandler,
  type ConvertOAuthHandlerDeps,
  type ConvertWebhookBridgeDeps,
  type FetchRouter,
  type HostAdapter,
  type HostKitPortDeps,
  type Secret,
  type ShopifyFunctionsReconcileInput,
  type ShopifyFunctionsReconcileResult,
  type TenantGrant,
  type WebhookReceiver,
} from "@archwayai/convert-host";
import type pg from "pg";
import { SUPPORTED_SHOPIFY_API_VERSION, type RuntimeConfig } from "./env.ts";

/** The OAuth callback route `hostLifecycleRoutes` serves and `shopify.app.toml` registers. */
export const SHOPIFY_OAUTH_CALLBACK_PATH = "/v1/host/oauth/callback";

export interface ShopifyRuntimeAdapterDeps {
  readonly pool: pg.Pool;
  /** `parseRuntimeEnv(env).shopify`. */
  readonly shopify: NonNullable<RuntimeConfig["shopify"]>;
  readonly subjectHashKey: Secret;
  /** Token storage shared by OAuth, the webhook bridge, the host port and the reconciler. */
  readonly custody: ConvertOAuthHandlerDeps["oauth"]["custody"];
  readonly states: ConvertOAuthHandlerDeps["oauth"]["states"];
  readonly tenants: ConvertWebhookBridgeDeps["tenants"];
  readonly deliveries: ConvertWebhookBridgeDeps["deliveries"];
  readonly replays: ConvertWebhookBridgeDeps["replays"];
  /** The shop and custody key a tenant installed with; the Shopify adapter is attached here. */
  readonly resolveShopGrant: (tenantId: string) => Promise<Omit<TenantGrant, "host"> | undefined>;
  readonly resolveTenantId: ConvertOAuthHandlerDeps["resolveTenantId"];
  readonly analytics: HostKitPortDeps["analytics"];
  readonly sessionId: ConvertOAuthHandlerDeps["sessionId"];
  readonly priorState: ConvertOAuthHandlerDeps["priorState"];
  readonly onLifecycleRefused: ConvertWebhookBridgeDeps["onLifecycleRefused"];
  readonly onInstalled?: ConvertOAuthHandlerDeps["onInstalled"];
  readonly afterInstallUrl?: ConvertOAuthHandlerDeps["afterInstallUrl"];
  readonly onDataRequest?: ConvertWebhookBridgeDeps["onDataRequest"];
  readonly onCustomerRedact?: ConvertWebhookBridgeDeps["onCustomerRedact"];
  readonly shopRedactionApproval?: ConvertWebhookBridgeDeps["shopRedactionApproval"];
  /** Defaults to a new router, which is installed as the library fetch. A supplied router is left as given. */
  readonly router?: FetchRouter | undefined;
  /** Test seam for the Admin GraphQL transport. */
  readonly admin?: AdminGraphql | undefined;
  readonly now?: (() => Date) | undefined;
  readonly shadowMode?: boolean | undefined;
  readonly shadowSinkUrl?: string | undefined;
  readonly shadowFetch?: typeof fetch | undefined;
  readonly shadowLog?: ((line: string) => void) | undefined;
}

export interface ShopifyRuntimeAdapters {
  readonly host: HostAdapter;
  readonly hostPort: ConvertHostPort;
  readonly oauthHandler: ConvertOAuthHandler;
  readonly webhooks: { readonly shopifyReceiver: WebhookReceiver };
  readonly reconcileFunctions: (
    input: ShopifyFunctionsReconcileInput,
  ) => Promise<ShopifyFunctionsReconcileResult>;
}

/**
 * One Shopify adapter and every piece built on it, ready for `bootConvertApiServer(env, adapters)`. Credentials come
 * only from the parsed runtime config; nothing here logs or returns them.
 */
export function createShopifyRuntimeAdapters(
  deps: ShopifyRuntimeAdapterDeps,
): ShopifyRuntimeAdapters {
  // Fail closed before anything is built: host-kit sends every Admin call at its pinned version, so a different
  // configured version would be recorded on connections while never actually being used.
  if (
    deps.shopify.apiVersion !== SUPPORTED_SHOPIFY_API_VERSION ||
    SHOPIFY_ADMIN_API_VERSION !== SUPPORTED_SHOPIFY_API_VERSION
  ) {
    throw new Error(`Shopify API version must be ${SUPPORTED_SHOPIFY_API_VERSION}`);
  }
  let router = deps.router;
  if (router === undefined) {
    router = createFetchRouter();
    router.install();
  }
  router.allowShopifyShops();
  const host = shopifyHost({
    clientId: deps.shopify.apiKey,
    clientSecret: deps.shopify.appSecret,
    appOrigin: deps.shopify.appOrigin,
    scopes: deps.shopify.scopes,
    router,
  });
  const resolveGrant = async (tenantId: string): Promise<TenantGrant | undefined> => {
    const found = await deps.resolveShopGrant(tenantId);
    return found && { ...found, host };
  };
  const shadowFlags = deps.shadowMode
    ? {
        shadowMode: true as const,
        shadowSinkUrl: deps.shadowSinkUrl,
        shadowFetch: deps.shadowFetch,
        shadowLog: deps.shadowLog,
      }
    : {};
  const hostPort = createHostKitPort({
    resolveGrant,
    custody: deps.custody,
    analytics: deps.analytics,
    admin: deps.admin,
    ...shadowFlags,
  });
  const oauthHandler = createConvertOAuthHandler({
    pool: deps.pool,
    oauth: {
      host,
      states: deps.states,
      custody: deps.custody,
      callbackPath: SHOPIFY_OAUTH_CALLBACK_PATH,
      ...(deps.now ? { now: deps.now } : {}),
    },
    apiVersion: deps.shopify.apiVersion,
    sessionId: deps.sessionId,
    priorState: deps.priorState,
    resolveTenantId: deps.resolveTenantId,
    onInstalled: deps.onInstalled,
    afterInstallUrl: deps.afterInstallUrl,
  });
  const shopifyReceiver = createConvertWebhookBridge({
    pool: deps.pool,
    host,
    tenants: deps.tenants,
    deliveries: deps.deliveries,
    replays: deps.replays,
    custody: deps.custody,
    hostPort,
    subjectHashKey: deps.subjectHashKey,
    resolveTenantId: deps.resolveTenantId,
    onLifecycleRefused: deps.onLifecycleRefused,
    onDataRequest: deps.onDataRequest,
    onCustomerRedact: deps.onCustomerRedact,
    shopRedactionApproval: deps.shopRedactionApproval,
    now: deps.now,
  });
  const reconcileFunctions = createShopifyFunctionsReconciler({
    resolveGrant,
    custody: deps.custody,
    admin: deps.admin,
    now: deps.now,
    ...shadowFlags,
  });
  return { host, hostPort, oauthHandler, webhooks: { shopifyReceiver }, reconcileFunctions };
}
