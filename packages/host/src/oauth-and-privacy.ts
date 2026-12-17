import { provisionTenant, withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  beginOAuth,
  completeOAuth,
  createWebhookReceiver,
  tenantKeyToString,
  type CallbackFailure,
  type DeliveryLog,
  type ErasureHandler,
  type HostAdapter,
  type InstallGrant,
  type InstallState,
  type OAuthDeps,
  type ReplayLedger,
  type Secret,
  type ShopLifecycleEvent,
  type ShopLifecycleRefused,
  type TenantKey,
  type TenantResolver,
  type TokenCustody,
  type WebhookReceiver,
} from "@archwayai/host-kit";
import type pg from "pg";
import type { ConvertHostPort } from "./host-port.ts";
import { createOrdersCreateTopicHandler } from "./orders-consumer.ts";

export const CONVERT_APP = "convert";

/**
 * What Convert answers to a `customers/data_request`. Convert stores no customer PII: its tables hold hashed tokens,
 * order and product ids, and aggregate answers, so there is nothing to hand over.
 */
export interface ConvertDataRequestRecord {
  readonly tenant: TenantKey;
  readonly customerId: string;
  readonly dataRequestId: string | undefined;
  readonly ordersRequested: readonly string[];
  readonly webhookId: string;
  readonly receivedAt: Date;
  readonly piiHeld: false;
  readonly records: readonly [];
}

export type ShopLifecycleOutcome =
  /** The shop's data was changed. For `shop/redact`, `retainedTables` lists tables the runtime role may not purge. */
  | { readonly kind: "applied"; readonly retainedTables: readonly string[] }
  /** The host still says the token is live: the shop reinstalled, so an old delivery must not undo the install. */
  | { readonly kind: "skipped_install_live" }
  /** No Convert tenant exists for the shop, so there is nothing to change or purge. */
  | { readonly kind: "skipped_unknown_tenant" };

export interface ConvertWebhookBridgeDeps {
  readonly pool: pg.Pool;
  readonly host: HostAdapter;
  readonly tenants: TenantResolver;
  readonly deliveries: DeliveryLog;
  readonly replays: ReplayLedger;
  readonly custody: Pick<TokenCustody, "get">;
  readonly hostPort: ConvertHostPort;
  /** Keys the cart-token hash; the same key the render API uses. */
  readonly subjectHashKey: Secret;
  /** Maps the host's tenant key to Convert's tenant id, or `undefined` when the shop never installed Convert. */
  readonly resolveTenantId: (key: TenantKey) => Promise<string | undefined>;
  /** Alert a person: the receiver logs nothing. */
  readonly onLifecycleRefused: (refused: ShopLifecycleRefused) => Promise<void>;
  readonly onDataRequest?: ((record: ConvertDataRequestRecord) => Promise<void>) | undefined;
  readonly onCustomerRedact?:
    ((request: Parameters<ErasureHandler>[0]) => Promise<void>) | undefined;
  readonly onShopLifecycleHandled?:
    ((event: ShopLifecycleEvent, outcome: ShopLifecycleOutcome) => Promise<void>) | undefined;
  readonly now?: (() => Date) | undefined;
}

/** Operational and configuration tables a `shop/redact` empties, children before parents. */
export const SHOP_REDACT_TABLES = [
  "experiment_exposures",
  "events_rollup_daily",
  "survey_responses",
  "survey_impressions",
  "survey_questions",
  "copurchase_edges",
  "copurchase_product_counts",
  "copurchase_variant_counts",
  "promo_placements",
  "blocks",
  "rulesets",
  "experiments",
  "landing_pages",
  "host_connections",
] as const;

/** Append-only for the runtime role (migration 0002), so a purge tries it and reports it if refused. */
const APPEND_ONLY_TABLE = "order_receipts";
const INSUFFICIENT_PRIVILEGE = "42501";

async function markUninstalled(client: DbClient, tenantId: string): Promise<void> {
  await client.query(
    "update convert.tenants set status = 'uninstalled', updated_at = now() where tenant_id = $1",
    [tenantId],
  );
  await client.query(
    `update convert.host_connections
        set status = 'disconnected', uninstalled_at = coalesce(uninstalled_at, now()), updated_at = now()
      where tenant_id = $1 and status <> 'disconnected'`,
    [tenantId],
  );
}

/** Deletes inside the tenant's own transaction; FORCE RLS keeps every statement to this tenant's rows. */
async function purgeShop(client: DbClient, tenantId: string): Promise<readonly string[]> {
  await markUninstalled(client, tenantId);
  for (const table of SHOP_REDACT_TABLES) {
    await client.query(`delete from convert.${table} where tenant_id = $1`, [tenantId]);
  }
  const retained: string[] = [];
  await client.query("savepoint purge_receipts");
  try {
    await client.query(`delete from convert.${APPEND_ONLY_TABLE} where tenant_id = $1`, [tenantId]);
    await client.query("release savepoint purge_receipts");
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : "";
    if (code !== INSUFFICIENT_PRIVILEGE) throw error;
    await client.query("rollback to savepoint purge_receipts");
    retained.push(APPEND_ONLY_TABLE);
  }
  return retained;
}

/**
 * The host-kit webhook receiver for Convert: `orders/create`, the app lifecycle (`app/uninstalled`, `shop/redact`) and
 * the customer privacy topics, for both Shopify and Archway Commerce. Every handler gives the same result when the
 * host repeats a delivery.
 */
export function createConvertWebhookBridge(deps: ConvertWebhookBridgeDeps): WebhookReceiver {
  const erase: ErasureHandler = async (request) => {
    if (request.kind === "customer_data_request") {
      await deps.onDataRequest?.({
        tenant: request.tenant,
        customerId: request.customerId,
        dataRequestId: request.dataRequestId,
        ordersRequested: request.ordersRequested,
        webhookId: request.webhookId,
        receivedAt: request.receivedAt,
        piiHeld: false,
        records: [],
      });
      return;
    }
    // Nothing keyed by customer is stored, so there is nothing to erase.
    await deps.onCustomerRedact?.(request);
  };

  const onShopLifecycle = async (event: ShopLifecycleEvent): Promise<void> => {
    const report = (outcome: ShopLifecycleOutcome): Promise<void> | undefined =>
      deps.onShopLifecycleHandled?.(event, outcome);
    const tenantId = await deps.resolveTenantId(event.tenant);
    if (tenantId === undefined) {
      await report({ kind: "skipped_unknown_tenant" });
      return;
    }
    if (event.tokenHeld && event.hostAnswer.status === "live") {
      await report({ kind: "skipped_install_live" });
      return;
    }
    let retainedTables: readonly string[] = [];
    await withTenantTransaction(deps.pool, tenantId, async (client) => {
      if (event.topic === "shop/redact") {
        retainedTables = await purgeShop(client, tenantId);
      } else {
        await markUninstalled(client, tenantId);
      }
    });
    await report({ kind: "applied", retainedTables });
  };

  return createWebhookReceiver({
    host: deps.host,
    app: CONVERT_APP,
    tenants: deps.tenants,
    deliveries: deps.deliveries,
    replays: deps.replays,
    custody: deps.custody,
    topics: {
      "orders/create": createOrdersCreateTopicHandler({
        pool: deps.pool,
        hostPort: deps.hostPort,
        subjectHashKey: deps.subjectHashKey,
        resolveTenantId: deps.resolveTenantId,
      }),
    },
    erase,
    onShopLifecycle,
    onLifecycleRefused: deps.onLifecycleRefused,
    ...(deps.now ? { now: deps.now } : {}),
  });
}

export interface ConvertOAuthHandler {
  start(request: Request): Promise<Response>;
  callback(request: Request): Promise<Response>;
}

export interface ConvertOAuthHandlerDeps {
  readonly pool: pg.Pool;
  readonly oauth: OAuthDeps;
  /** Convert's `api_version` for the connection row, for example the Admin API version the host adapter calls. */
  readonly apiVersion: string;
  /** The app's own browser session id, or `undefined` when there is no session (the request is refused 401). */
  readonly sessionId: (request: Request) => Promise<string | undefined> | string | undefined;
  /** The install state before this consent, from the app's install store. Read the host-kit `completeOAuth` notes. */
  readonly priorState: (request: Request) => Promise<InstallState>;
  readonly resolveTenantId: (key: TenantKey) => Promise<string | undefined>;
  /** Told once a grant is stored and Convert's tenant is active, so the app can index the new tenant id. */
  readonly onInstalled?:
    | ((installed: { readonly tenantId: string; readonly grant: InstallGrant }) => Promise<void>)
    | undefined;
  /** Where to send the browser after an install. Without it the callback answers 200 JSON. */
  readonly afterInstallUrl?: ((grant: InstallGrant) => string) | undefined;
}

const BEGIN_STATUS = {
  invalid_shop: 400,
  unknown_shop: 400,
  bot_detected: 403,
  begin_failed: 502,
} as const;

function callbackStatus(code: CallbackFailure["code"]): number {
  switch (code) {
    case "bot_detected":
    case "scope_insufficient":
      return 403;
    case "token_request_refused":
    case "token_response_invalid":
    case "token_unusable":
    case "probe_failed":
    case "tenant_key_failed":
    case "custody_failed":
      return 502;
    default:
      return 400;
  }
}

function withCookies(response: Response, setCookie: readonly string[]): Response {
  response.headers.set("cache-control", "private, no-store");
  for (const line of setCookie) response.headers.append("set-cookie", line);
  return response;
}

const failure = (status: number, error: string): Response =>
  withCookies(Response.json({ error }, { status }), []);

/** Creates or reactivates Convert's tenant and its host connection for a finished grant. Idempotent. */
async function activateTenant(deps: ConvertOAuthHandlerDeps, grant: InstallGrant): Promise<string> {
  const key = grant.tenant;
  let tenantId = await deps.resolveTenantId(key);
  if (tenantId === undefined) {
    const tenant = await provisionTenant(deps.pool, {
      tenantKey: tenantKeyToString(key),
      host: key.host,
      deployment: key.deployment,
      ...(key.kind === "shop" ? { shopId: key.shopId } : { clientId: key.clientId }),
    });
    tenantId = tenant.tenantId;
  }
  await withTenantTransaction(deps.pool, tenantId, async (client) => {
    await client.query(
      "update convert.tenants set status = 'active', updated_at = now() where tenant_id = $1",
      [tenantId],
    );
    await client.query(
      `insert into convert.host_connections
         (tenant_id, host, deployment, shop_domain, api_version, scopes, status, installed_at)
       values ($1, $2, $3, $4, $5, $6, 'active', now())
       on conflict (tenant_id, host, deployment) do update
         set shop_domain = excluded.shop_domain, api_version = excluded.api_version,
             scopes = excluded.scopes, status = 'active', installed_at = now(),
             uninstalled_at = null, updated_at = now()`,
      [tenantId, key.host, key.deployment, grant.shop, deps.apiVersion, [...grant.scopes]],
    );
  });
  return tenantId;
}

/** Wraps host-kit's OAuth begin and complete. It fails closed: any refusal is a status with an error code and no detail. */
export function createConvertOAuthHandler(deps: ConvertOAuthHandlerDeps): ConvertOAuthHandler {
  return {
    async start(request) {
      const sessionId = await deps.sessionId(request);
      if (sessionId === undefined) return failure(401, "missing_session");
      const shop = new URL(request.url).searchParams.get("shop");
      const begun = await beginOAuth(deps.oauth, { request, shop, sessionId, app: CONVERT_APP });
      if (!begun.ok) return failure(BEGIN_STATUS[begun.error], begun.error);
      const response = new Response(null, {
        status: 302,
        headers: { location: begun.value.redirectTo },
      });
      return withCookies(response, begun.value.setCookie);
    },

    async callback(request) {
      const sessionId = await deps.sessionId(request);
      if (sessionId === undefined) return failure(401, "missing_session");
      const done = await completeOAuth(deps.oauth, {
        request,
        sessionId,
        app: CONVERT_APP,
        priorState: await deps.priorState(request),
      });
      if (!done.ok) return failure(callbackStatus(done.error.code), done.error.code);
      const grant = done.value;
      const tenantId = await activateTenant(deps, grant);
      await deps.onInstalled?.({ tenantId, grant });
      const target = deps.afterInstallUrl?.(grant);
      const response =
        target === undefined
          ? Response.json({ status: "installed", shop: grant.shop }, { status: 200 })
          : new Response(null, { status: 302, headers: { location: target } });
      return withCookies(response, grant.setCookie);
    },
  };
}
