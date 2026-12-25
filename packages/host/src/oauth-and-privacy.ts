import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  beginOAuth,
  completeOAuth,
  createWebhookReceiver,
  scopesSatisfy,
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
  type TokenRecord,
  type WebhookReceiver,
} from "@archwayai/host-kit";
import type pg from "pg";
import type { ConvertHostPort } from "./host-port.ts";
import { losslessOrdersToRedact, readDataRequestIds } from "./lossless-order-ids.ts";
import { normalizeOrderId } from "./order-id.ts";
import { backgroundCopurchaseRefresh, createOrdersCreateTopicHandler } from "./orders-consumer.ts";

export const CONVERT_APP = "convert";

export type ConvertDataRequestRecord = Extract<
  Parameters<ErasureHandler>[0],
  { kind: "customer_data_request" }
>;

export type ShopLifecycleOutcome =
  | { readonly kind: "applied" }
  | { readonly kind: "redaction_incomplete"; readonly retainedTables: readonly string[] }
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
  /** Read independent approval for this tenant, tied to the specific grant whose removal was confirmed. */
  readonly shopRedactionApproval?:
    | ((
        tenantId: string,
      ) => Promise<{ readonly tenantId: string; readonly grantId: string } | undefined>)
    | undefined;
  readonly onShopLifecycleHandled?:
    ((event: ShopLifecycleEvent, outcome: ShopLifecycleOutcome) => Promise<void>) | undefined;
  readonly now?: (() => Date) | undefined;
}

/**
 * Acknowledging handlers for hosts that keep no customer-linked records of their own. The bridge always erases
 * Convert's order-linked rows for `customers/redact` before it calls `onCustomerRedact`, so this redact handler only
 * records the request. `customers/data_request` is still refused unless the host wires `onDataRequest`.
 * `onRecord` lets the host audit each acknowledged request.
 */
export function createNoPiiPrivacyHandlers(
  onRecord?: (request: Parameters<ErasureHandler>[0]) => void | Promise<void>,
): {
  readonly onDataRequest: (record: ConvertDataRequestRecord) => Promise<void>;
  readonly onCustomerRedact: (request: Parameters<ErasureHandler>[0]) => Promise<void>;
} {
  return {
    onDataRequest: async (record) => {
      await onRecord?.(record);
    },
    onCustomerRedact: async (request) => {
      await onRecord?.(request);
    },
  };
}

/** Operational and configuration tables a `shop/redact` empties, children before parents. */
export const SHOP_REDACT_TABLES = [
  "experiment_exposures",
  "experiment_exposures_rollup_daily",
  "events_rollup_daily",
  "survey_responses",
  "survey_impressions",
  "hosted_survey_submissions",
  "survey_questions",
  "copurchase_edges",
  "copurchase_product_counts",
  "copurchase_variant_counts",
  "tenant_order_counters",
  "post_purchase_changeset_ledger",
  "post_purchase_funnel_state",
  "promo_placements",
  "quizzes",
  "blocks",
  "rulesets",
  "experiments",
  "landing_pages",
  "host_delivery_claims",
  "host_connections",
] as const;

const MATCH_TENANT = `select status from convert.tenants
   where tenant_id = $1 and tenant_key = $2 and host = $3 and deployment = $4
     and ($5::text is null or shop_id is null or shop_id = $5)
     and ($6::text is null or client_id is null or client_id = $6)`;

async function lockTenantBinding(
  client: DbClient,
  tenantId: string,
  key: TenantKey,
): Promise<string> {
  const tenant = await client.query<{ status: string }>(
    `${MATCH_TENANT} for update`,
    tenantBinding(tenantId, key),
  );
  const row = tenant.rows[0];
  if (!row) throw new Error("Tenant binding changed");
  return row.status;
}

function tenantBinding(tenantId: string, key: TenantKey) {
  return [
    tenantId,
    tenantKeyToString(key),
    key.host,
    key.deployment,
    key.kind === "shop" ? key.shopId : null,
    key.kind === "stopgap" ? key.clientId : null,
  ];
}

async function lifecycleTenantId(
  deps: ConvertWebhookBridgeDeps,
  key: TenantKey,
): Promise<string | undefined> {
  if (key.host !== deps.host.id || key.deployment !== deps.host.deployment) {
    throw new Error("Tenant binding changed");
  }
  const resolved = await deps.resolveTenantId(key);
  if (resolved !== undefined) return resolved;
  // The host can uninstall after OAuth commits but before onInstalled publishes the binding.
  const candidate = deriveOAuthTenantId(key);
  return withTenantTransaction(
    deps.pool,
    candidate,
    async (client) => {
      const match = await client.query(MATCH_TENANT, tenantBinding(candidate, key));
      return match.rowCount ? candidate : undefined;
    },
    { readOnly: true },
  );
}

/** Host answers that say nothing about the grant, yet are expected once a shop has been uninstalled for a while. */
const UNANSWERABLE_AFTER_UNINSTALL: ReadonlySet<string> = new Set([
  "no_token",
  "access_token_expired",
]);

async function tenantStatus(pool: pg.Pool, tenantId: string): Promise<string | undefined> {
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) =>
      (
        await client.query<{ status: string }>(
          "select status from convert.tenants where tenant_id = $1",
          [tenantId],
        )
      ).rows[0]?.status,
    { readOnly: true },
  );
}

/** `convert.redact_customer_orders` takes at most this many order keys per call. */
const REDACT_ORDER_KEYS_PER_CALL = 1_000;

const ORDER_GID_DIGITS_RE = /^gid:\/\/(?:shopify|archway)\/Order\/([1-9]\d{0,19})$/;
const UNSAFE_ORDER_ID_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * The keys an order may be stored under, for both ways a host names it. A numeric id `123`, a
 * `gid://shopify/Order/123` and Thank-You's `gid://shopify/OrderIdentity/123` all give the canonical
 * `gid://shopify/Order/123` and the bare `123` legacy rows used; `gid://archway/Order/<id>` gives itself, plus the bare
 * digits when numeric. Anything else (blank, control or bidi characters, or not an order id) is dropped: Convert never
 * stores an order under any other key.
 */
export function customerRedactOrderKeys(ordersToRedact: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const raw of ordersToRedact) {
    if (UNSAFE_ORDER_ID_CHARS.test(raw)) continue;
    const canonical = normalizeOrderId(raw.trim());
    if (canonical === undefined) continue;
    keys.add(canonical);
    const digits = ORDER_GID_DIGITS_RE.exec(canonical)?.[1];
    if (digits !== undefined) keys.add(digits);
  }
  return [...keys];
}

export interface ConvertCustomerRedactDeps {
  readonly pool: pg.Pool;
  /** Maps the host's tenant key to Convert's tenant id, or `undefined` when the shop never installed Convert. */
  readonly resolveTenantId: (key: TenantKey) => Promise<string | undefined>;
}

/**
 * Erases every order-linked row Convert holds for a `customers/redact` request (survey responses and impressions,
 * exposures, order receipts and post-purchase state) through the audited `convert.redact_customer_orders` function,
 * inside the tenant's own transaction. A shop Convert does not know deletes nothing. Repeating a request is safe.
 */
export function createConvertCustomerRedactHandler(
  deps: ConvertCustomerRedactDeps,
): (request: Parameters<ErasureHandler>[0]) => Promise<{ readonly deletedRows: number }> {
  return async (request) => {
    if (request.kind !== "customer_redact") throw new Error("Not a customer redaction request");
    const keys = customerRedactOrderKeys(request.ordersToRedact);
    if (keys.length === 0) return { deletedRows: 0 };
    const tenantId = await deps.resolveTenantId(request.tenant);
    if (tenantId === undefined) return { deletedRows: 0 };
    // Commit each chunk in its own transaction so each transaction performs at most one exposure DELETE before
    // acquiring rollup advisory locks (preserving global lock hierarchy 1 -> 2a -> 2b -> 3 across >1,000 keys).
    let deletedRows = 0;
    for (let start = 0; start < keys.length; start += REDACT_ORDER_KEYS_PER_CALL) {
      const chunk = keys.slice(start, start + REDACT_ORDER_KEYS_PER_CALL);
      deletedRows += await withTenantTransaction(
        deps.pool,
        tenantId,
        async (client) => {
          const res = await client.query<{ n: number }>(
            "select convert.redact_customer_orders($1, $2) as n",
            [tenantId, chunk],
          );
          return res.rows[0]?.n ?? 0;
        },
        { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000 },
      );
    }
    return { deletedRows };
  };
}

/** Marks the tenant uninstalled and its connections disconnected. Call with the tenant row locked `for update`. */
export async function markUninstalled(client: DbClient, tenantId: string): Promise<void> {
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

/**
 * Waits for every post-purchase writer of this tenant to finish and keeps new ones out until commit. The post-purchase
 * API, orders/create linking, customers/redact and the retention purge all hold this lock shared before they lock a
 * purchase, so one exclusive lock covers a shop of any size. The caller already holds the tenant row `for update`,
 * the level above it in the lock order migration 0016 documents.
 */
async function lockShopPostPurchase(client: DbClient, tenantId: string): Promise<void> {
  await client.query(
    `select pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('convert.post_purchase_tenant:' || $1::uuid::pg_catalog.text, 0))`,
    [tenantId],
  );
}

/**
 * Deletes inside the tenant's own transaction; FORCE RLS keeps every statement to this tenant's rows. Post-purchase
 * rows go under the exclusive tenant post-purchase lock, ledger rows before funnel rows. Call with the tenant row
 * locked `for update`. Returns the tables that still hold rows (empty when the purge is complete).
 */
export async function purgeShop(client: DbClient, tenantId: string): Promise<readonly string[]> {
  await markUninstalled(client, tenantId);
  await lockShopPostPurchase(client, tenantId);
  for (const table of SHOP_REDACT_TABLES) {
    await client.query(`delete from convert.${table} where tenant_id = $1`, [tenantId]);
  }
  // Receipts, config apply receipts and workflow runs are not deletable by convert_app; the audited SECURITY DEFINER
  // functions are the only path, and only for this uninstalled tenant.
  await client.query("select convert.redact_tenant_order_receipts($1)", [tenantId]);
  await client.query("select convert.redact_tenant_shop_data($1)", [tenantId]);
  // The tenant key stays so a redelivered redact and a reinstall still find this tenant.
  await client.query(
    `update convert.tenants
        set display_name = '', shop_id = null, config_digest = null, status = 'uninstalled', updated_at = now()
      where tenant_id = $1`,
    [tenantId],
  );
  const receipts = await client.query(
    "select 1 from convert.order_receipts where tenant_id = $1 limit 1",
    [tenantId],
  );
  return receipts.rowCount ? ["order_receipts"] : [];
}

/**
 * The host-kit webhook receiver for Convert: `orders/create`, the app lifecycle (`app/uninstalled`, `shop/redact`) and
 * the customer privacy topics, for both Shopify and Archway Commerce. Every handler gives the same result when the
 * host repeats a delivery.
 */
export function createConvertWebhookBridge(deps: ConvertWebhookBridgeDeps): WebhookReceiver {
  const redactCustomer = createConvertCustomerRedactHandler({
    pool: deps.pool,
    resolveTenantId: (key) => lifecycleTenantId(deps, key),
  });
  // The body of the delivery being handled. The kit hands `erase` only its parsed request, whose numeric order ids
  // went through JSON.parse; the signature-verified raw text keeps their exact digits.
  const deliveryBody = new AsyncLocalStorage<string | undefined>();
  const erase: ErasureHandler = async (request) => {
    const rawBody = deliveryBody.getStore();
    if (rawBody === undefined) throw new Error("Customer privacy body unavailable");
    // Order-linked surveys can contain free text. A host integration must resolve the actual records.
    if (request.kind === "customer_data_request") {
      if (!deps.onDataRequest) throw new Error("Data request handler unavailable");
      return deps.onDataRequest({ ...request, ...readDataRequestIds(rawBody) });
    }
    // Convert and the host integration erase the same exact orders.
    const correctedRequest = {
      ...request,
      ordersToRedact: losslessOrdersToRedact(rawBody, request.ordersToRedact),
    };
    await redactCustomer(correctedRequest);
    await deps.onCustomerRedact?.(correctedRequest);
  };

  const onShopLifecycle = async (event: ShopLifecycleEvent): Promise<void> => {
    const report = (outcome: ShopLifecycleOutcome): Promise<void> | undefined =>
      deps.onShopLifecycleHandled?.(event, outcome);
    const tenantId = await lifecycleTenantId(deps, event.tenant);
    if (tenantId === undefined) {
      await report({ kind: "skipped_unknown_tenant" });
      return;
    }
    if (event.tokenHeld && event.hostAnswer.status === "live") {
      await report({ kind: "skipped_install_live" });
      return;
    }
    const confirmedGone = event.tokenHeld && event.hostAnswer.status === "not_live";
    // Shopify sends shop/redact 48 hours after an uninstall, when the token may be released or expired and the host
    // can no longer answer. An already uninstalled tenant with an explicit approval may still be purged.
    const releasedAfterUninstall =
      event.topic === "shop/redact" &&
      UNANSWERABLE_AFTER_UNINSTALL.has(event.hostAnswer.reason) &&
      (await tenantStatus(deps.pool, tenantId)) === "uninstalled";
    if (!confirmedGone && !releasedAfterUninstall) {
      throw new Error("Unconfirmed lifecycle event");
    }
    if (event.topic === "shop/redact") {
      // A rotated credential can also cause a 401. Only an independently approved grant can be purged.
      const approval = await deps.shopRedactionApproval?.(tenantId);
      const approvedGrant = event.tokenHeld
        ? approval?.grantId === event.grantId
        : typeof approval?.grantId === "string" && approval.grantId.length > 0;
      if (approval?.tenantId !== tenantId || !approvedGrant) {
        throw new Error("Shop redaction is not authorized for this grant");
      }
    }
    const retainedTables = await withTenantTransaction(deps.pool, tenantId, async (client) => {
      const status = await lockTenantBinding(client, tenantId, event.tenant);
      const held = await deps.custody.get({ tenant: event.tenant, app: CONVERT_APP });
      if (held?.grantId !== event.grantId) throw new Error("Grant changed during lifecycle check");
      if (!confirmedGone && status !== "uninstalled") {
        throw new Error("Grant changed during lifecycle check");
      }
      if (event.topic === "shop/redact") return purgeShop(client, tenantId);
      await markUninstalled(client, tenantId);
      return [];
    });
    if (retainedTables.length) {
      await report({ kind: "redaction_incomplete", retainedTables });
      throw new Error("Shop redaction incomplete");
    }
    await report({ kind: "applied" });
  };

  const receiver = createWebhookReceiver({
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
        scheduleCopurchaseRefresh: backgroundCopurchaseRefresh(deps.pool),
        resolveTenantId: deps.resolveTenantId,
        requireActiveInstall: true,
      }),
    },
    erase,
    onShopLifecycle,
    onLifecycleRefused: deps.onLifecycleRefused,
    ...(deps.now ? { now: deps.now } : {}),
  });
  return {
    receive: (input) => deliveryBody.run(decodeBody(input.rawBody), () => receiver.receive(input)),
  };
}

/** The receiver's own decoding: a string as is, bytes as strict UTF-8, and `undefined` (refused 400) otherwise. */
function decodeBody(raw: string | Uint8Array): string | undefined {
  if (typeof raw === "string") return raw;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return undefined;
  }
}

export interface ConvertOAuthHandler {
  start(request: Request): Promise<Response>;
  callback(request: Request): Promise<Response>;
  /** The tenant a successful `callback` response installed, so callers can invalidate only that tenant's caches. */
  installedTenantId?(response: Response): string | undefined;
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

/**
 * UUIDv8 for a new, host-verified tenant. Retry uses the same RLS scope even if indexing failed. Every install path
 * (OAuth here, the Shopify shell bridge in `apps/api`) must use this one derivation so a shop maps to one tenant id.
 */
export function deriveOAuthTenantId(key: TenantKey): string {
  const bytes = createHash("sha256")
    .update("archway-convert:oauth-tenant:v1\0")
    .update(tenantKeyToString(key))
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A reinstall refused because an earlier `shop/redact` left receipts behind without a disconnected binding. */
export class ShopRedactionIncompleteError extends Error {
  override name = "ShopRedactionIncompleteError";
  constructor() {
    super("Shop redaction incomplete");
  }
}

/**
 * An ordinary uninstall keeps its disconnected binding. Redaction removes it. Throws `ShopRedactionIncompleteError`
 * when a redacted shop still holds receipts. Call with the tenant row already locked `for update`.
 */
export async function requireReinstallAllowed(
  client: DbClient,
  tenantId: string,
  key: TenantKey,
): Promise<void> {
  const pending = await client.query(
    `select 1 from convert.order_receipts
     where tenant_id = $1 and not exists (
       select 1 from convert.host_connections
       where tenant_id = $1 and host = $2 and deployment = $3 and status = 'disconnected'
     ) limit 1`,
    [tenantId, key.host, key.deployment],
  );
  if (pending.rowCount) throw new ShopRedactionIncompleteError();
}

async function activateTenant(
  client: DbClient,
  tenantId: string,
  key: TenantKey,
  record: TokenRecord,
  apiVersion: string,
): Promise<void> {
  // shop/redact clears shop_id; a reinstall restores it from the verified key.
  await client.query(
    `update convert.tenants set status = 'active', shop_id = coalesce(shop_id, $2), updated_at = now()
      where tenant_id = $1`,
    [tenantId, key.kind === "shop" ? key.shopId : null],
  );
  await client.query(
    `insert into convert.host_connections
       (tenant_id, host, deployment, shop_domain, api_version, scopes, status, installed_at)
     values ($1, $2, $3, $4, $5, $6, 'active', now())
     on conflict (tenant_id, host, deployment) do update
       set shop_domain = excluded.shop_domain, api_version = excluded.api_version,
           scopes = excluded.scopes, status = 'active', installed_at = now(),
           uninstalled_at = null, updated_at = now()`,
    [tenantId, record.host, record.deployment, record.shop, apiVersion, [...record.scopes]],
  );
}

/** Host-kit calls put only after verifying the grant. Serialize its CAS with uninstall and redact. */
function installCustody(
  deps: ConvertOAuthHandlerDeps,
): TokenCustody & { readonly installedId: string | undefined } {
  const { custody, host } = deps.oauth;
  let installedId: string | undefined;
  return {
    get installedId() {
      return installedId;
    },
    get: (grant) => custody.get(grant),
    delete: (grant, expect) => custody.delete(grant, expect),
    async put(grant, record, expect) {
      const key = grant.tenant;
      if (
        key.host !== host.id ||
        key.deployment !== host.deployment ||
        record.host !== key.host ||
        record.deployment !== key.deployment
      ) {
        throw new Error("Install tenant mismatch");
      }
      const resolved = await deps.resolveTenantId(key);
      const tenantId = resolved ?? deriveOAuthTenantId(key);
      // Host-kit retains a re-consent with insufficient scopes but refuses the install.
      const activate = scopesSatisfy(record.scopes, host.scopes);
      const missed = new Error("Grant changed during install");
      let stored = false;
      try {
        await withTenantTransaction(deps.pool, tenantId, async (client) => {
          if (resolved === undefined) {
            await client.query(
              `insert into convert.tenants
                 (tenant_id, tenant_key, host, deployment, shop_id, client_id, status)
               values ($1, $2, $3, $4, $5, $6, 'uninstalled')
               on conflict (tenant_id) do nothing`,
              tenantBinding(tenantId, key),
            );
          }
          const status = await lockTenantBinding(client, tenantId, key);
          if (status === "uninstalled") await requireReinstallAllowed(client, tenantId, key);
          if (activate) await activateTenant(client, tenantId, key, record, deps.apiVersion);
          stored = await custody.put(grant, record, expect);
          if (!stored) throw missed;
        });
        if (activate) installedId = tenantId;
      } catch (error) {
        if (error === missed) return false;
        if (!stored) throw error;
        // A failed COMMIT cannot undo custody. Avoid host-kit's first-grant uninstall and fail the callback.
      }
      return true;
    },
  };
}

/** Wraps host-kit's OAuth begin and complete. It fails closed: any refusal is a status with an error code and no detail. */
export function createConvertOAuthHandler(deps: ConvertOAuthHandlerDeps): ConvertOAuthHandler {
  const installedTenants = new WeakMap<Response, string>();
  return {
    installedTenantId: (response) => installedTenants.get(response),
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
      const custody = installCustody(deps);
      const done = await completeOAuth(
        { ...deps.oauth, custody },
        {
          request,
          sessionId,
          app: CONVERT_APP,
          priorState: await deps.priorState(request),
        },
      );
      if (!done.ok) return failure(callbackStatus(done.error.code), done.error.code);
      const grant = done.value;
      const tenantId = custody.installedId;
      if (tenantId === undefined) return failure(502, "activation_failed");
      await deps.onInstalled?.({ tenantId, grant });
      const target = deps.afterInstallUrl?.(grant);
      const response =
        target === undefined
          ? Response.json({ status: "installed", shop: grant.shop }, { status: 200 })
          : new Response(null, { status: 302, headers: { location: target } });
      const installed = withCookies(response, grant.setCookie);
      installedTenants.set(installed, tenantId);
      return installed;
    },
  };
}
