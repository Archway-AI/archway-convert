import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  isValidUuid,
  managedShopifyTenantId,
  resolveActiveShopifyTenant,
  withTenantTransaction,
  type DbClient,
} from "@archwayai/convert-db";
import {
  backgroundCopurchaseRefresh,
  consumeOrderCreated,
  customerRedactOrderKeys,
  deriveOAuthTenantId,
  markUninstalled,
  OrderPayloadError,
  parseOrderWebhook,
  parseTenantKey,
  purgeShop,
  requireReinstallAllowed,
  SHOPIFY_DEPLOYMENT,
  ShopRedactionIncompleteError,
  tenantKeyToString,
  UnknownConvertTenantError,
  type ConvertHostPort,
  type OrderConsumeResult,
  type OrderCreated,
  type Secret,
  type TenantKey,
} from "@archwayai/convert-host";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type pg from "pg";
import { z } from "zod";
import { SUPPORTED_SHOPIFY_API_VERSION } from "../runtime/env.ts";
import { isSafeStorefrontSubject, signStorefrontSessionToken } from "../storefront-auth.ts";
import type { ConvertTelemetry } from "../telemetry.ts";
import {
  createReplayGuard,
  DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
  REPLAY_GUARD_MAX_ENTRIES,
  REPLAY_GUARD_RETRY_AFTER_SECONDS,
  type ReplayGuard,
} from "../signature.ts";

/**
 * Server-to-server lifecycle bridge for the flagship Shopify App (`https://growthkit.archwayai.com`). The app already
 * verified Shopify's install, uninstall and GDPR webhooks; it forwards each one here signed with
 * `SHOPIFY_SHELL_PROVISIONING_SECRET` so Convert provisions and retires tenants without manual rows or admin tokens.
 */
export const SHOPIFY_SHELL_BRIDGE_CONTEXT = "shopify-shell-bridge-v1";
export const SHOPIFY_SHELL_BRIDGE_PREFIX = "/v1/host/shopify/shell";
export const MAX_SHOPIFY_SHELL_BODY_BYTES = 64 * 1024;
/**
 * Envelope cap for `/order-event`: accommodates a 1 MiB inner Shopify order JSON payload even under worst-case
 * quote/backslash JSON escaping (2x expansion = 2 MiB) plus envelope metadata (4 KiB), while keeping the six
 * lifecycle/GDPR/session routes strictly capped at 64 KiB.
 */
export const MAX_SHOPIFY_SHELL_ORDER_EVENT_BODY_BYTES = 2 * 1024 * 1024 + 4_096;
export const MAX_SHOPIFY_SHELL_ORDER_PAYLOAD_BYTES = 1024 * 1024;
export const SHOPIFY_SHELL_ORDER_TOPICS = ["orders/paid", "orders/create"] as const;
export type ShopifyShellOrderTopic = (typeof SHOPIFY_SHELL_ORDER_TOPICS)[number];
export const SHOPIFY_SHELL_NONCE_HEADER = "x-archway-nonce";
export const SHOPIFY_SHELL_TIMESTAMP_HEADER = "x-archway-timestamp";
export const SHOPIFY_SHELL_SIGNATURE_HEADER = "x-archway-signature";
/**
 * Optional capability header sent by v2 Shopify Shell senders (`"2"`) that understand the
 * dedicated `ignored_redacted_order` terminal status on `/order-event`. Senders without this
 * header (such as previous releases during mixed-version rolling deploys) receive the
 * already-accepted `ignored_foreign_order` terminal status annotated with `reason: "redacted_order"`.
 */
export const SHOPIFY_SHELL_ORDER_BRIDGE_VERSION_HEADER = "x-archway-order-bridge-version";
export const SHOPIFY_SHELL_ORDER_BRIDGE_V2 = "2";
/** Storefront session tokens minted by `/storefront-session` live this long unless the caller asks otherwise. */
export const DEFAULT_SHELL_STOREFRONT_SESSION_TTL_SECONDS = 900;
export const MIN_SHELL_STOREFRONT_SESSION_TTL_SECONDS = 60;
export const MAX_SHELL_STOREFRONT_SESSION_TTL_SECONDS = 3_600;

/** Set on every bridge response, errors and 404s included. */
export const SHOPIFY_SHELL_SECURITY_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

const TIMESTAMP_RE = /^\d{1,12}$/;
const NONCE_RE = /^[a-f0-9]{32,128}$/;
const SIGNATURE_RE = /^v2=([a-f0-9]{64})$/;
const SHOP_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const SCOPE_RE = /^[a-z_]{1,64}$/;
const CONTROL_CHARS_RE = /\p{Cc}/u;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
/** `convert.redact_customer_orders` takes at most this many order keys per call. */
const REDACT_ORDER_KEYS_PER_CALL = 1_000;
const REPLAY_SCOPE = "shopify-shell";
const UNIQUE_VIOLATION = "23505";
const ACTIVE_SHOP_INDEX = "uq_convert_host_connections_shopify_active_shop";
const TENANT_KEY_CONSTRAINT = "tenants_tenant_key_key";

export interface ShopifyShellBridgeSigningInput {
  /** Defaults to `POST`, the only method the bridge serves. */
  readonly method?: string | undefined;
  /** The exact request pathname, for example `/v1/host/shopify/shell/provision`. */
  readonly path: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly body: string | Uint8Array;
}

/**
 * `v2=<hex>` HMAC-SHA256 over
 * `["shopify-shell-bridge-v1", METHOD, pathname, timestamp, nonce, rawBody].join("\n")`.
 */
export function signShopifyShellBridgePayload(
  secret: Secret,
  input: ShopifyShellBridgeSigningInput,
): string {
  const hmac = createHmac("sha256", secret.reveal());
  hmac.update(
    [
      SHOPIFY_SHELL_BRIDGE_CONTEXT,
      (input.method ?? "POST").toUpperCase(),
      input.path,
      input.timestamp,
      input.nonce,
      "",
    ].join("\n"),
  );
  hmac.update(input.body);
  return `v2=${hmac.digest("hex")}`;
}

interface LifecycleTenantCache {
  invalidate(tenantId: string): void;
}

interface LifecycleSnapshotCache {
  invalidateTenant(tenantId: string): unknown;
}

export interface ShopifyShellBridgeOptions {
  readonly pool: pg.Pool;
  readonly secret: Secret;
  /** Used by `/order-event` to record order receipts, co-purchase edges, and experiment attribution. */
  readonly hostPort?: ConvertHostPort | undefined;
  /** Keys `hashCartToken` during `/order-event` attribution; must match the render API's key. */
  readonly subjectHashKey?: Secret | undefined;
  readonly activeTenants?: LifecycleTenantCache | undefined;
  readonly snapshotCache?: LifecycleSnapshotCache | false | undefined;
  readonly telemetry?: ConvertTelemetry | undefined;
  /** Accepted clock skew either way, in seconds. Default 300. */
  readonly toleranceSeconds?: number | undefined;
  /** Only an explicit `false` turns replay rejection off (tests that resend identical bytes). */
  readonly dedupeReplays?: boolean | undefined;
  /** Defaults to a dedicated guard holding at most 50,000 live requests. */
  readonly replayGuard?: ReplayGuard | undefined;
  /** Per-IP limiter run before any other check. */
  readonly rateLimit?: MiddlewareHandler | undefined;
  readonly now?: (() => Date) | undefined;
  /**
   * Signs the `v1.` storefront session tokens `/storefront-session` mints (`CONVERT_STOREFRONT_SESSION_SECRET`). Unset:
   * that path answers 503 `storefront_session_not_configured`.
   */
  readonly storefrontSessionSecret?: Secret | undefined;
}

interface BridgeEnv {
  Variables: { shellBody: unknown };
}

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500 | 503;

/** A refusal decided inside a tenant transaction; thrown so the transaction rolls back. */
class BridgeRefusal extends Error {
  readonly status: 409 | 500;
  readonly code: string;
  constructor(status: 409 | 500, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const shopDomain = z.string().max(253).regex(SHOP_DOMAIN_RE);
const shopId = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value === value.trim() && !CONTROL_CHARS_RE.test(value));

const ProvisionBody = z.strictObject({
  shopDomain,
  shopId,
  scopes: z
    .array(z.string().regex(SCOPE_RE))
    .max(64)
    .refine((scopes) => new Set(scopes).size === scopes.length),
  displayName: z
    .string()
    .max(200)
    .refine((value) => !CONTROL_CHARS_RE.test(value))
    .optional(),
});
const UninstallBody = z.strictObject({ shopDomain, shopId });
const RedactShopBody = z.strictObject({ shopDomain, shopId, confirmedNotLive: z.boolean() });
const RedactCustomerBody = z.strictObject({
  shopDomain,
  shopId,
  ordersToRedact: z.array(z.string().max(128)).max(10_000),
});
const DataRequestBody = z.strictObject({
  shopDomain,
  shopId,
  ordersRequested: z.array(z.string().max(128)).max(10_000),
});
const OrderEventBody = z.strictObject({
  shopDomain,
  shopId,
  topic: z.enum(SHOPIFY_SHELL_ORDER_TOPICS),
  body: z
    .string()
    .min(2)
    .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_SHOPIFY_SHELL_ORDER_PAYLOAD_BYTES),
  webhookId: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => value === value.trim() && !CONTROL_CHARS_RE.test(value))
    .optional(),
});
const DATA_REQUEST_ROW_LIMIT = 1_000;

const StorefrontSessionMintBody = z.strictObject({
  shopDomain,
  tenantId: z
    .string()
    .refine((value) => isValidUuid(value) && value === value.toLowerCase())
    .optional(),
  subjectToken: z.string().refine(isSafeStorefrontSubject).optional(),
  ttlSeconds: z
    .int()
    .min(MIN_SHELL_STOREFRONT_SESSION_TTL_SECONDS)
    .max(MAX_SHELL_STOREFRONT_SESSION_TTL_SECONDS)
    .default(DEFAULT_SHELL_STOREFRONT_SESSION_TTL_SECONDS),
});

function fail(c: Context, status: ErrorStatus, error: string, headers?: Record<string, string>) {
  return c.json({ error }, status, { ...SHOPIFY_SHELL_SECURITY_HEADERS, ...headers });
}

const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  for (const [name, value] of Object.entries(SHOPIFY_SHELL_SECURITY_HEADERS)) {
    c.res.headers.set(name, value);
  }
};

const requireJson: MiddlewareHandler = async (c, next) => {
  const mediaType = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return fail(c, 415, "invalid_content_type");
  await next();
};

const sizeLimit = bodyLimit({
  maxSize: MAX_SHOPIFY_SHELL_BODY_BYTES,
  onError: (c) => fail(c, 413, "payload_too_large"),
});

const orderEventSizeLimit = bodyLimit({
  maxSize: MAX_SHOPIFY_SHELL_ORDER_EVENT_BODY_BYTES,
  onError: (c) => fail(c, 413, "payload_too_large"),
});

function hmacMatches(
  secret: Secret,
  received: string,
  input: ShopifyShellBridgeSigningInput,
): boolean {
  const expected = Buffer.from(signShopifyShellBridgePayload(secret, input).slice(3), "hex");
  const actual = Buffer.from(received, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function authenticate(
  options: ShopifyShellBridgeOptions,
  maxBodyBytes: number,
  guard: ReplayGuard | undefined,
): MiddlewareHandler<BridgeEnv> {
  const tolerance = options.toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
  if (!Number.isSafeInteger(tolerance) || tolerance < 1) {
    throw new RangeError("toleranceSeconds must be a positive integer");
  }
  return async (c, next) => {
    const timestamp = c.req.header(SHOPIFY_SHELL_TIMESTAMP_HEADER);
    const nonce = c.req.header(SHOPIFY_SHELL_NONCE_HEADER);
    const signature = SIGNATURE_RE.exec(c.req.header(SHOPIFY_SHELL_SIGNATURE_HEADER) ?? "")?.[1];
    if (timestamp === undefined || !TIMESTAMP_RE.test(timestamp)) {
      return fail(c, 401, "invalid_timestamp");
    }
    if (nonce === undefined || !NONCE_RE.test(nonce) || signature === undefined) {
      return fail(c, 401, "invalid_signature");
    }
    const nowMs = (options.now?.() ?? new Date()).getTime();
    if (Math.abs(nowMs / 1000 - Number(timestamp)) > tolerance) {
      return fail(c, 401, "stale_timestamp");
    }
    const raw = new Uint8Array(await c.req.arrayBuffer());
    if (raw.byteLength > maxBodyBytes) return fail(c, 413, "payload_too_large");
    const path = new URL(c.req.raw.url).pathname;
    if (
      !hmacMatches(options.secret, signature, {
        method: c.req.method,
        path,
        timestamp,
        nonce,
        body: raw,
      })
    ) {
      return fail(c, 401, "invalid_signature");
    }
    if (guard !== undefined) {
      const key = createHash("sha256")
        .update([timestamp, nonce, signature].join("\0"))
        .digest("hex");
      const claim = guard.claim(key, REPLAY_SCOPE, nowMs + tolerance * 2 * 1000, nowMs);
      if (claim === "replay") return fail(c, 401, "replayed_request");
      if (claim === "capacity") {
        return fail(c, 503, "replay_guard_saturated", {
          "retry-after": String(REPLAY_GUARD_RETRY_AFTER_SECONDS),
        });
      }
    }
    let body: unknown;
    try {
      body = JSON.parse(UTF8.decode(raw));
    } catch {
      return fail(c, 400, "invalid_request");
    }
    c.set("shellBody", body);
    await next();
  };
}

/** The shop's tenant key, or `undefined` when `shopId` is not a Shopify shop id. */
function shopTenantKey(id: string): TenantKey | undefined {
  const parsed = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId: id,
  });
  return parsed.ok ? parsed.value : undefined;
}

/**
 * The deployment Managed Install tenants created before they bound `shopify` still carry. `/provision` moves such a
 * row onto `shopify`; uninstall and redaction serve it as it is.
 */
const LEGACY_MANAGED_DEPLOYMENT = "default";

/**
 * A tenant row is this shop's when it is a Shopify tenant not bound to another shop id, and it carries either the
 * shop's standard OAuth / shell key on the `shopify` deployment or the Managed Install key `shopify:default:<domain>`
 * on the `shopify` deployment or the legacy `default` one. `matches` is false for an existing row bound elsewhere; no
 * row means no such tenant.
 */
const MATCH_BINDING = `select status, deployment,
       (host = 'shopify' and (shop_id is null or shop_id = $2)
         and ((tenant_key = $3 and deployment = $4)
           or (tenant_key = 'shopify:default:' || $5
               and deployment in ($4, '${LEGACY_MANAGED_DEPLOYMENT}')))) as matches
   from convert.tenants
  where workspace_id = $1`;

interface Binding {
  readonly status: string;
  readonly deployment: string;
}

function bindingParams(tenantId: string, domain: string, key: TenantKey) {
  return [
    tenantId,
    key.kind === "shop" ? key.shopId : null,
    tenantKeyToString(key),
    SHOPIFY_DEPLOYMENT,
    domain,
  ];
}

type BindingState = "match" | "conflict" | "absent";

/** Whether `tenantId` is this shop's Shopify tenant. Read-only, inside the tenant's own RLS scope. */
async function bindingState(
  pool: pg.Pool,
  tenantId: string,
  domain: string,
  key: TenantKey,
): Promise<BindingState> {
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const row = (
        await client.query<{ matches: boolean }>(
          MATCH_BINDING,
          bindingParams(tenantId, domain, key),
        )
      ).rows[0];
      if (row === undefined) return "absent";
      return row.matches ? "match" : "conflict";
    },
    { readOnly: true },
  );
}

async function tenantMatchesKey(
  pool: pg.Pool,
  tenantId: string,
  domain: string,
  key: TenantKey,
): Promise<boolean> {
  return (await bindingState(pool, tenantId, domain, key)) === "match";
}

/**
 * Locks the tenant row and returns its status and the deployment it is bound to, or refuses when the binding no
 * longer matches the shop.
 */
async function lockBinding(
  client: DbClient,
  tenantId: string,
  domain: string,
  key: TenantKey,
): Promise<Binding> {
  const row = (
    await client.query<Binding & { matches: boolean }>(
      `${MATCH_BINDING} for update`,
      bindingParams(tenantId, domain, key),
    )
  ).rows[0];
  if (row === undefined || !row.matches) throw new BridgeRefusal(409, "tenant_binding_conflict");
  return { status: row.status, deployment: row.deployment };
}

/** The bound refs a legacy Managed Install connection carries onto `shopify`. */
interface LegacyConnectionRefs {
  readonly secret_slot_ref: string | null;
  readonly webhook_secret_slot_ref: string | null;
  readonly checkout_block_provider_id: string | null;
}

/** The shop's key on the deployment its tenant is actually bound to. */
function keyOn(key: TenantKey, deployment: string): TenantKey {
  return { ...key, deployment } as TenantKey;
}

/**
 * The shop's existing tenant, each candidate only if its binding matches: the active one for its domain, else the
 * derived standard one, else the Managed Install one, which an uninstalled or redacted Managed Install still holds.
 */
async function locateTenant(
  pool: pg.Pool,
  domain: string,
  key: TenantKey,
): Promise<string | undefined> {
  const active = await resolveActiveShopifyTenant(pool, domain);
  if (active !== null && (await tenantMatchesKey(pool, active, domain, key))) return active;
  const derived = deriveOAuthTenantId(key);
  if (derived !== active && (await tenantMatchesKey(pool, derived, domain, key))) return derived;
  const managed = managedShopifyTenantId(domain);
  if (managed !== active && (await tenantMatchesKey(pool, managed, domain, key))) return managed;
  return undefined;
}

/**
 * The tenant `/provision` binds: the domain's active tenant when it is this shop, else its existing derived or
 * Managed Install tenant, else a new derived one. Refuses when the active or Managed Install tenant is another shop's,
 * whether or not this shop already has a derived tenant.
 */
async function provisionTarget(pool: pg.Pool, domain: string, key: TenantKey): Promise<string> {
  const derived = deriveOAuthTenantId(key);
  const active = await resolveActiveShopifyTenant(pool, domain);
  if (active !== null) {
    // A legacy tenant created before ids were derived keeps its id when it is this same shop.
    if (active === derived || (await tenantMatchesKey(pool, active, domain, key))) return active;
    throw new BridgeRefusal(409, "shop_claimed_by_other_tenant");
  }
  // The domain's Managed Install tenant, even uninstalled, still belongs to its shop: refuse before this shop's own
  // derived tenant could be bound to a domain another shop holds.
  const managed = managedShopifyTenantId(domain);
  const managedState = await bindingState(pool, managed, domain, key);
  if (managedState === "conflict") throw new BridgeRefusal(409, "shop_claimed_by_other_tenant");
  if (await tenantMatchesKey(pool, derived, domain, key)) return derived;
  return managedState === "match" ? managed : derived;
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const pgError = error as { code?: unknown; constraint?: unknown } | null;
  return pgError?.code === UNIQUE_VIOLATION && pgError.constraint === constraint;
}

export function shopifyShellBridgeRoutes(options: ShopifyShellBridgeOptions): Hono<BridgeEnv> {
  const { pool } = options;
  const app = new Hono<BridgeEnv>();
  const invalidate = (tenantId: string): void => {
    options.activeTenants?.invalidate(tenantId);
    if (options.snapshotCache) options.snapshotCache.invalidateTenant(tenantId);
  };
  const guard =
    options.dedupeReplays === false
      ? undefined
      : (options.replayGuard ??
        createReplayGuard({
          maxEntries: REPLAY_GUARD_MAX_ENTRIES,
          maxPerTenant: REPLAY_GUARD_MAX_ENTRIES,
        }));
  const auth = authenticate(options, MAX_SHOPIFY_SHELL_BODY_BYTES, guard);
  const orderEventAuth = authenticate(options, MAX_SHOPIFY_SHELL_ORDER_EVENT_BODY_BYTES, guard);
  const passThrough: MiddlewareHandler = (_c, next) => next();

  app.use("*", securityHeaders);
  for (const path of [
    "/provision",
    "/uninstall",
    "/redact-shop",
    "/redact-customer",
    "/storefront-session",
    "/data-request",
  ]) {
    app.post(path, options.rateLimit ?? passThrough, requireJson, sizeLimit, auth);
  }
  app.post(
    "/order-event",
    options.rateLimit ?? passThrough,
    requireJson,
    orderEventSizeLimit,
    orderEventAuth,
  );

  /** Runs `handler`, turning a bridge refusal or an unexpected redaction gap into its JSON answer. */
  const answer = async (c: Context<BridgeEnv>, handler: () => Promise<Response>) => {
    try {
      return await handler();
    } catch (error) {
      if (error instanceof BridgeRefusal) return fail(c, error.status, error.code);
      if (error instanceof ShopRedactionIncompleteError) {
        return fail(c, 409, "redaction_incomplete");
      }
      if (isUniqueViolation(error, ACTIVE_SHOP_INDEX)) {
        return fail(c, 409, "shop_claimed_by_other_tenant");
      }
      if (isUniqueViolation(error, TENANT_KEY_CONSTRAINT)) {
        return fail(c, 409, "tenant_binding_conflict");
      }
      throw error;
    }
  };

  app.post("/provision", (c) =>
    answer(c, async () => {
      const parsed = ProvisionBody.safeParse(c.get("shellBody"));
      const key = parsed.success ? shopTenantKey(parsed.data.shopId) : undefined;
      if (!parsed.success || key === undefined) return fail(c, 400, "invalid_request");
      const { shopDomain: domain, shopId: id, scopes, displayName = "" } = parsed.data;
      const tenantId = await provisionTarget(pool, domain, key);
      const created = await withTenantTransaction(pool, tenantId, async (client) => {
        const inserted = await client.query(
          `insert into convert.tenants
             (workspace_id, tenant_key, host, deployment, shop_id, client_id, display_name, status)
           values ($1, $2, 'shopify', $3, $4, null, $5, 'uninstalled')
           on conflict (workspace_id) do nothing
           returning workspace_id AS tenant_id`,
          [tenantId, tenantKeyToString(key), SHOPIFY_DEPLOYMENT, id, displayName],
        );
        const { status, deployment } = await lockBinding(client, tenantId, domain, key);
        if (status === "uninstalled") {
          await requireReinstallAllowed(client, tenantId, keyOn(key, deployment));
        }
        const taken = await client.query<{ taken: boolean }>(
          "select convert.is_shopify_shop_claimed_by_other_tenant($1, $2) as taken",
          [tenantId, domain],
        );
        if (taken.rows[0]?.taken === true) {
          throw new BridgeRefusal(409, "shop_claimed_by_other_tenant");
        }
        let legacy: LegacyConnectionRefs | undefined;
        if (deployment !== SHOPIFY_DEPLOYMENT) {
          // A legacy Managed Install row moves onto `shopify`; its old connection would hold the shop's active index,
          // so it is removed and its bound refs carried onto the `shopify` connection.
          const moved = await client.query<LegacyConnectionRefs>(
            `delete from convert.host_connections
             where workspace_id = $1 and host = 'shopify' and deployment = $2
             returning secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id`,
            [tenantId, deployment],
          );
          legacy = moved.rows[0];
        }
        await client.query(
          `update convert.tenants
              set status = 'active', shop_id = coalesce(shop_id, $2), deployment = $4,
                  display_name = case when $3 <> '' then $3 else display_name end,
                  updated_at = now()
            where workspace_id = $1`,
          [tenantId, id, displayName, SHOPIFY_DEPLOYMENT],
        );
        // Scopes are the shop's live grant; bound refs are never cleared and an existing `shopify` row's refs win.
        await client.query(
          `insert into convert.host_connections
             (workspace_id, host, deployment, shop_domain, api_version, scopes, status, installed_at,
              secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id)
           values ($1, 'shopify', $2, $3, $4, $5, 'active', now(), $6, $7, $8)
           on conflict (workspace_id, host, deployment) do update
             set shop_domain = excluded.shop_domain, api_version = excluded.api_version,
                 scopes = excluded.scopes, status = 'active', installed_at = now(),
                 secret_slot_ref = coalesce(convert.host_connections.secret_slot_ref, excluded.secret_slot_ref),
                 webhook_secret_slot_ref = coalesce(
                   convert.host_connections.webhook_secret_slot_ref, excluded.webhook_secret_slot_ref),
                 checkout_block_provider_id = coalesce(
                   convert.host_connections.checkout_block_provider_id, excluded.checkout_block_provider_id),
                 uninstalled_at = null, updated_at = now()`,
          [
            tenantId,
            SHOPIFY_DEPLOYMENT,
            domain,
            SUPPORTED_SHOPIFY_API_VERSION,
            scopes,
            legacy?.secret_slot_ref ?? null,
            legacy?.webhook_secret_slot_ref ?? null,
            legacy?.checkout_block_provider_id ?? null,
          ],
        );
        return inserted.rowCount === 1;
      });
      invalidate(tenantId);
      return c.json(
        { status: "active", tenantId, shopDomain: domain, created },
        200,
        SHOPIFY_SHELL_SECURITY_HEADERS,
      );
    }),
  );

  app.post("/uninstall", (c) =>
    answer(c, async () => {
      const parsed = UninstallBody.safeParse(c.get("shellBody"));
      const key = parsed.success ? shopTenantKey(parsed.data.shopId) : undefined;
      if (!parsed.success || key === undefined) return fail(c, 400, "invalid_request");
      const tenantId = await locateTenant(pool, parsed.data.shopDomain, key);
      if (tenantId === undefined) {
        return c.json({ status: "skipped_unknown_tenant" }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
      }
      await withTenantTransaction(pool, tenantId, async (client) => {
        await lockBinding(client, tenantId, parsed.data.shopDomain, key);
        await markUninstalled(client, tenantId);
      });
      invalidate(tenantId);
      return c.json({ status: "uninstalled", tenantId }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
    }),
  );

  app.post("/redact-shop", (c) =>
    answer(c, async () => {
      const parsed = RedactShopBody.safeParse(c.get("shellBody"));
      const key = parsed.success ? shopTenantKey(parsed.data.shopId) : undefined;
      if (!parsed.success || key === undefined) return fail(c, 400, "invalid_request");
      const tenantId = await locateTenant(pool, parsed.data.shopDomain, key);
      if (tenantId === undefined) {
        return c.json({ status: "skipped_unknown_tenant" }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
      }
      const retained = await withTenantTransaction(pool, tenantId, async (client) => {
        const { status } = await lockBinding(client, tenantId, parsed.data.shopDomain, key);
        // A delayed shop/redact must never purge a shop that reinstalled after its uninstall.
        if (!parsed.data.confirmedNotLive && status !== "uninstalled") {
          throw new BridgeRefusal(409, "shop_is_active");
        }
        return purgeShop(client, tenantId);
      });
      invalidate(tenantId);
      if (retained.length > 0) return fail(c, 500, "redaction_incomplete");
      return c.json({ status: "redacted", tenantId }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
    }),
  );

  app.post("/redact-customer", (c) =>
    answer(c, async () => {
      const parsed = RedactCustomerBody.safeParse(c.get("shellBody"));
      const key = parsed.success ? shopTenantKey(parsed.data.shopId) : undefined;
      if (!parsed.success || key === undefined) return fail(c, 400, "invalid_request");
      const tenantId = await locateTenant(pool, parsed.data.shopDomain, key);
      if (tenantId === undefined) {
        return c.json(
          { status: "skipped_unknown_tenant", deletedRows: 0 },
          200,
          SHOPIFY_SHELL_SECURITY_HEADERS,
        );
      }
      const keys = customerRedactOrderKeys(parsed.data.ordersToRedact);
      if (keys.length === 0) {
        return c.json(
          { status: "redacted", tenantId, deletedRows: 0 },
          200,
          SHOPIFY_SHELL_SECURITY_HEADERS,
        );
      }
      // Commit each chunk in its own transaction so each transaction performs at most one exposure DELETE before
      // acquiring rollup advisory locks (preserving global lock hierarchy 1 -> 2a -> 2b -> 3 across >1,000 keys).
      let deletedRows = 0;
      for (let start = 0; start < keys.length; start += REDACT_ORDER_KEYS_PER_CALL) {
        const chunk = keys.slice(start, start + REDACT_ORDER_KEYS_PER_CALL);
        deletedRows += await withTenantTransaction(
          pool,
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
      return c.json(
        { status: "redacted", tenantId, deletedRows },
        200,
        SHOPIFY_SHELL_SECURITY_HEADERS,
      );
    }),
  );

  // Mints a short-lived storefront session token for an installed shop's active tenant, so the Shopify App can hand
  // its storefront surfaces a credential without holding the storefront signing secret itself.
  app.post("/storefront-session", async (c) => {
    const parsed = StorefrontSessionMintBody.safeParse(c.get("shellBody"));
    if (!parsed.success) return fail(c, 400, "invalid_request");
    const secret = options.storefrontSessionSecret;
    if (secret === undefined) return fail(c, 503, "storefront_session_not_configured");
    const { shopDomain: domain, tenantId: claimed, subjectToken, ttlSeconds } = parsed.data;
    const tenantId = await resolveActiveShopifyTenant(pool, domain);
    if (tenantId === null) return fail(c, 404, "unknown_tenant");
    if (claimed !== undefined && claimed !== tenantId.toLowerCase()) {
      return fail(c, 403, "tenant_mismatch");
    }
    const now = options.now?.() ?? new Date();
    const token = signStorefrontSessionToken(secret, {
      tenantId,
      subjectToken,
      ttlSeconds,
      scoped: true,
      now,
    });
    const expiresAtIso = new Date(
      (Math.floor(now.getTime() / 1000) + ttlSeconds) * 1000,
    ).toISOString();
    return c.json(
      { status: "minted", token, tenantId, expiresAtIso },
      200,
      SHOPIFY_SHELL_SECURITY_HEADERS,
    );
  });

  app.post("/data-request", (c) =>
    answer(c, async () => {
      const parsed = DataRequestBody.safeParse(c.get("shellBody"));
      const key = parsed.success ? shopTenantKey(parsed.data.shopId) : undefined;
      if (!parsed.success || key === undefined) return fail(c, 400, "invalid_request");
      const empty = {
        orderReceipts: [],
        surveyResponses: [],
        surveyImpressions: [],
        experimentExposures: [],
        postPurchaseFunnels: [],
        postPurchaseLedger: [],
        hostedSurveySubmissions: [],
      };
      const tenantId = await locateTenant(pool, parsed.data.shopDomain, key);
      if (tenantId === undefined) {
        return c.json(
          { status: "skipped_unknown_tenant", ...empty },
          200,
          SHOPIFY_SHELL_SECURITY_HEADERS,
        );
      }
      const keys = customerRedactOrderKeys(parsed.data.ordersRequested);
      if (keys.length === 0) {
        return c.json({ status: "ok", tenantId, ...empty }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
      }
      const exported = await withTenantTransaction(
        pool,
        tenantId,
        async (client) => {
          const receiptsRes = await client.query<{
            order_id: string;
            subtotal_cents: string | number;
            currency_code: string;
            ordered_at: Date | string;
            lines_json: unknown;
            checkout_token: string | null;
            order_token: string | null;
          }>(
            `select order_id, subtotal_cents, currency_code, ordered_at, lines_json, checkout_token, order_token
               from convert.order_receipts
              where workspace_id = $1 and order_id = any($2::text[])
              order by ordered_at asc, order_id asc
              limit $3`,
            [tenantId, keys, DATA_REQUEST_ROW_LIMIT],
          );
          const tokens = [
            ...new Set(
              receiptsRes.rows
                .flatMap((r) => [r.checkout_token, r.order_token])
                .filter((t): t is string => typeof t === "string" && t.length > 0),
            ),
          ];
          const surveysRes = await client.query<{
            order_id: string;
            survey_key: string;
            selected_option_key: string;
            other_text: string | null;
            follow_up_option_key: string | null;
            follow_up_text: string | null;
            submitted_at: Date | string;
          }>(
            `select order_id, survey_key, selected_option_key, other_text,
                    follow_up_option_key, follow_up_text, submitted_at
               from convert.survey_responses
              where workspace_id = $1 and order_id = any($2::text[])
              order by submitted_at asc, order_id asc
              limit $3`,
            [tenantId, keys, DATA_REQUEST_ROW_LIMIT],
          );
          const impressionsRes = await client.query<{
            order_id: string;
            survey_key: string;
            surface: string;
            slot: string;
            impressed_at: Date | string;
          }>(
            `select order_id, survey_key, surface, slot, impressed_at
               from convert.survey_impressions
              where workspace_id = $1 and order_id = any($2::text[])
              order by impressed_at asc, order_id asc
              limit $3`,
            [tenantId, keys, DATA_REQUEST_ROW_LIMIT],
          );
          const exposuresRes = await client.query<{
            order_id: string;
            experiment_key: string;
            variant_key: string;
            slot: string;
            currency_code: string | null;
            subtotal_cents: string | number | null;
            exposed_at: Date | string;
            converted_at: Date | string | null;
          }>(
            `select order_id, experiment_key, variant_key, slot, currency_code,
                    subtotal_cents, exposed_at, converted_at
               from convert.experiment_exposures
              where workspace_id = $1 and order_id = any($2::text[])
              order by exposed_at asc, order_id asc
              limit $3`,
            [tenantId, keys, DATA_REQUEST_ROW_LIMIT],
          );
          const funnelsRes = await client.query<{
            order_id: string | null;
            funnel_key: string;
            current_step_key: string;
            step_history: unknown;
            accepted_variant_ids: unknown;
            created_at: Date | string;
          }>(
            `select order_id, funnel_key, current_step_key, step_history, accepted_variant_ids, created_at
               from convert.post_purchase_funnel_state
              where workspace_id = $1
                and (order_id = any($2::text[]) or reference_id = any($2::text[]) or reference_id = any($3::text[]))
              order by created_at asc
              limit $4`,
            [tenantId, keys, tokens, DATA_REQUEST_ROW_LIMIT],
          );
          const ledgerRes = await client.query<{
            order_id: string | null;
            funnel_key: string;
            step_key: string;
            signed_at: Date | string;
          }>(
            `select order_id, funnel_key, step_key, signed_at
               from convert.post_purchase_changeset_ledger
              where workspace_id = $1
                and (order_id = any($2::text[]) or reference_id = any($2::text[]) or reference_id = any($3::text[]))
              order by signed_at asc
              limit $4`,
            [tenantId, keys, tokens, DATA_REQUEST_ROW_LIMIT],
          );

          // Only stored rows carry an answer; a claimed row is an in-flight link reservation with no shopper data.
          const hostedRes = await client.query<{
            order_id: string;
            survey_key: string;
            answer_json: unknown;
            created_at: Date | string;
          }>(
            `select order_id, survey_key, answer_json, created_at
               from convert.hosted_survey_submissions
              where workspace_id = $1 and status = 'stored' and order_id = any($2::text[])
              order by created_at asc, order_id asc
              limit $3`,
            [tenantId, keys, DATA_REQUEST_ROW_LIMIT],
          );

          const iso = (v: Date | string | null): string | null =>
            v === null ? null : v instanceof Date ? v.toISOString() : String(v);

          return {
            orderReceipts: receiptsRes.rows.map((r) => ({
              orderId: r.order_id,
              subtotalCents: Number(r.subtotal_cents),
              currencyCode: r.currency_code,
              orderedAt: iso(r.ordered_at),
              lines: r.lines_json,
            })),
            surveyResponses: surveysRes.rows.map((r) => ({
              orderId: r.order_id,
              surveyKey: r.survey_key,
              selectedOptionKey: r.selected_option_key,
              otherText: r.other_text,
              followUpOptionKey: r.follow_up_option_key,
              followUpText: r.follow_up_text,
              submittedAt: iso(r.submitted_at),
            })),
            surveyImpressions: impressionsRes.rows.map((r) => ({
              orderId: r.order_id,
              surveyKey: r.survey_key,
              surface: r.surface,
              slot: r.slot,
              impressedAt: iso(r.impressed_at),
            })),
            experimentExposures: exposuresRes.rows.map((r) => ({
              orderId: r.order_id,
              experimentKey: r.experiment_key,
              variantKey: r.variant_key,
              slot: r.slot,
              currencyCode: r.currency_code,
              subtotalCents: r.subtotal_cents === null ? null : Number(r.subtotal_cents),
              exposedAt: iso(r.exposed_at),
              convertedAt: iso(r.converted_at),
            })),
            postPurchaseFunnels: funnelsRes.rows.map((r) => ({
              orderId: r.order_id,
              funnelKey: r.funnel_key,
              currentStepKey: r.current_step_key,
              stepHistory: r.step_history,
              acceptedVariantIds: r.accepted_variant_ids,
              createdAt: iso(r.created_at),
            })),
            postPurchaseLedger: ledgerRes.rows.map((r) => ({
              orderId: r.order_id,
              funnelKey: r.funnel_key,
              stepKey: r.step_key,
              signedAt: iso(r.signed_at),
            })),
            hostedSurveySubmissions: hostedRes.rows.map((r) => ({
              orderId: r.order_id,
              surveyKey: r.survey_key,
              answer: r.answer_json,
              submittedAt: iso(r.created_at),
            })),
          };
        },
        { readOnly: true, statementTimeoutMs: 15_000 },
      );
      return c.json({ status: "ok", tenantId, ...exported }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
    }),
  );

  app.post("/order-event", (c) =>
    answer(c, async () => {
      const parsed = OrderEventBody.safeParse(c.get("shellBody"));
      const key = parsed.success ? shopTenantKey(parsed.data.shopId) : undefined;
      if (!parsed.success || key === undefined) return fail(c, 400, "invalid_request");
      if (options.hostPort === undefined || options.subjectHashKey === undefined) {
        return fail(c, 503, "order_event_not_configured");
      }
      const { shopDomain: domain, body: rawOrderBody } = parsed.data;
      const tenantId = await locateTenant(pool, domain, key);
      if (tenantId === undefined) {
        return c.json({ status: "skipped_unknown_tenant" }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
      }
      const authority = await withTenantTransaction(
        pool,
        tenantId,
        async (client) => {
          const res = await client.query<{
            host: "shopify" | "commerce";
            deployment: string;
            tenantKey: string;
            tenant_status: string;
            connection_active: boolean;
          }>(
            `select t.host, t.deployment, t.tenant_key as "tenantKey", t.status as tenant_status,
                    hc.status is not null as connection_active
               from convert.tenants t
               left join convert.host_connections hc
                 on hc.workspace_id = t.workspace_id and hc.host = t.host and hc.deployment = t.deployment
                and hc.status = 'active'
              where t.workspace_id = $1`,
            [tenantId],
          );
          return res.rows[0] ?? null;
        },
        { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1_000 },
      );
      if (authority === null) {
        return c.json({ status: "skipped_unknown_tenant" }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
      }
      if (
        authority.host !== "shopify" ||
        authority.tenant_status !== "active" ||
        !authority.connection_active
      ) {
        return c.json(
          { status: "skipped_inactive_tenant", tenantId },
          200,
          SHOPIFY_SHELL_SECURITY_HEADERS,
        );
      }

      let order: OrderCreated;
      try {
        order = parseOrderWebhook(rawOrderBody, { defaultNamespace: "shopify" });
      } catch (error) {
        if (error instanceof OrderPayloadError) {
          return c.json(
            { status: "ignored_malformed", tenantId },
            200,
            SHOPIFY_SHELL_SECURITY_HEADERS,
          );
        }
        throw error;
      }

      // Always verify that Shopify's store actually owns this order before recording receipts or attribution,
      // mirroring `POST /v1/webhooks/shopify`: a misplaced or forged shop header can never contaminate another tenant.
      let ownership: Awaited<ReturnType<ConvertHostPort["confirmOrderOwnership"]>>;
      try {
        ownership = await options.hostPort.confirmOrderOwnership({
          tenantId,
          orderId: order.orderId,
        });
      } catch {
        ownership = "unavailable";
      }
      if (ownership === "not_found") {
        return c.json(
          { status: "ignored_foreign_order", tenantId },
          200,
          SHOPIFY_SHELL_SECURITY_HEADERS,
        );
      }
      if (ownership !== "confirmed") {
        return fail(c, 503, "order_ownership_unavailable");
      }

      let result: OrderConsumeResult;
      try {
        result = await consumeOrderCreated(
          {
            pool,
            hostPort: options.hostPort,
            subjectHashKey: options.subjectHashKey,
            activeInstall: {
              host: authority.host,
              deployment: authority.deployment,
              tenantKey: authority.tenantKey,
            },
            scheduleCopurchaseRefresh: backgroundCopurchaseRefresh(pool, {
              onError: (failure) => {
                options.telemetry?.recordFailOpen({
                  component: "copurchase_refresh",
                  reason: failure.errorCode ?? failure.errorName,
                });
              },
            }),
          },
          tenantId,
          order,
        );
      } catch (error) {
        if (error instanceof UnknownConvertTenantError) {
          return c.json(
            { status: "skipped_inactive_tenant", tenantId },
            200,
            SHOPIFY_SHELL_SECURITY_HEADERS,
          );
        }
        throw error;
      }

      if (result.status === "duplicate") {
        return c.json({ status: "duplicate", tenantId }, 200, SHOPIFY_SHELL_SECURITY_HEADERS);
      }
      if (result.status === "ignored_redacted_order") {
        const supportsRedactedStatus =
          c.req.header(SHOPIFY_SHELL_ORDER_BRIDGE_VERSION_HEADER)?.trim() ===
          SHOPIFY_SHELL_ORDER_BRIDGE_V2;
        return c.json(
          supportsRedactedStatus
            ? { status: "ignored_redacted_order", tenantId }
            : { status: "ignored_foreign_order", reason: "redacted_order", tenantId },
          200,
          SHOPIFY_SHELL_SECURITY_HEADERS,
        );
      }
      return c.json(
        {
          status: "processed",
          tenantId,
          edgesUpdated: result.edgesUpdated,
          attributed: result.attributed,
          rejectedClaims: result.rejectedClaims,
        },
        200,
        SHOPIFY_SHELL_SECURITY_HEADERS,
      );
    }),
  );

  return app;
}
