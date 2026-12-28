import { createHmac, timingSafeEqual } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  backgroundCopurchaseRefresh,
  consumeOrderCreated,
  isPrivacyTopic,
  isShopLifecycleTopic,
  OrderPayloadError,
  UnknownConvertTenantError,
  parseOrderWebhook,
  type OrderConsumeResult,
  type OrderCreated,
  type Secret,
  type WebhookReceiver,
} from "@archwayai/convert-host";
import { Hono } from "hono";
import type { ApiDeps } from "../app.ts";
import { TenantIdSchema } from "../contract.ts";
import { isStrongSecret } from "../signature.ts";

export const SHOPIFY_HMAC_HEADER = "x-shopify-hmac-sha256";
export const SHOPIFY_TOPIC_HEADER = "x-shopify-topic";
export const SHOPIFY_SHOP_DOMAIN_HEADER = "x-shopify-shop-domain";
export const SHOPIFY_WEBHOOK_ID_HEADER = "x-shopify-webhook-id";

export type WebhookHost = "commerce" | "shopify";
export type WebhookShopProof = "signature" | "header_only";

export interface WebhookTenantLookup {
  readonly host: WebhookHost;
  readonly shopDomain: string;
}

export interface WebhookTenantResolution {
  readonly tenantId: string;
  readonly secret: Secret;
  /**
   * `"signature"` only when a per-shop app secret uniquely proves the shop (Archway Commerce
   * per-shop app credentials). Defaults to `"header_only"`, which re-reads order ownership via
   * `hostPort.confirmOrderOwnership()` before attributing or recording receipts. Shopify webhooks
   * always enforce `"header_only"` because one app secret signs every shop.
   */
  readonly proof?: WebhookShopProof | undefined;
}

export type WebhookTenantResolver = (
  lookup: WebhookTenantLookup,
) => Promise<WebhookTenantResolution | null> | WebhookTenantResolution | null;

export interface WebhooksConfig {
  /** Full `@archwayai/host-kit` WebhookReceiver for Archway Commerce webhooks. */
  readonly commerceReceiver?: WebhookReceiver | undefined;
  /** Full `@archwayai/host-kit` WebhookReceiver for Shopify webhooks. */
  readonly shopifyReceiver?: WebhookReceiver | undefined;
  /**
   * Lightweight `orders/create` tenant + HMAC secret resolver for standalone Convert API
   * deployments receiving Archway Commerce webhooks (`POST /v1/webhooks/commerce`).
   */
  readonly resolveCommerceWebhookTenant?: WebhookTenantResolver | undefined;
  /**
   * Lightweight `orders/create` tenant + HMAC secret resolver for standalone Convert API
   * deployments receiving Shopify webhooks (`POST /v1/webhooks/shopify`).
   */
  readonly resolveShopifyWebhookTenant?: WebhookTenantResolver | undefined;
}

const NO_STORE = { "cache-control": "private, no-store" } as const;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SHOP_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Computes the Shopify / Archway Commerce `X-Shopify-Hmac-Sha256` base64 digest over raw bytes. */
export function signShopifyWebhook(secret: Secret, rawBody: string | Uint8Array): string {
  return createHmac("sha256", secret.reveal()).update(rawBody).digest("base64");
}

/** Constant-time verification of `X-Shopify-Hmac-Sha256` against the exact raw request bytes. */
export function verifyShopifyWebhookHmac(
  secret: Secret,
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
): boolean {
  if (signatureHeader === undefined) return false;
  const trimmed = signatureHeader.trim();
  if (trimmed.length === 0) return false;
  const expected = Buffer.from(signShopifyWebhook(secret, rawBody), "utf8");
  const given = Buffer.from(trimmed, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function normalizeHeader(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidShopDomain(domain: string): boolean {
  return domain.length <= 253 && SHOP_DOMAIN_RE.test(domain);
}

async function handleHostWebhook(
  deps: ApiDeps,
  host: WebhookHost,
  receiver: WebhookReceiver | undefined,
  resolveTenant: WebhookTenantResolver | undefined,
  headers: Headers,
  readBody: () => Promise<ArrayBuffer>,
  onReceiverThrow?: (() => void) | undefined,
): Promise<{
  readonly status: 200 | 400 | 401 | 404 | 500 | 503;
  readonly body: Record<string, unknown>;
}> {
  if (receiver !== undefined) {
    // Body-read failures happen before the receiver authenticates anything, so they must not trigger cache flushes.
    const rawBody = new Uint8Array(await readBody());
    let res: Awaited<ReturnType<WebhookReceiver["receive"]>>;
    try {
      res = await receiver.receive({ rawBody, headers });
    } catch (error) {
      onReceiverThrow?.();
      throw error;
    }
    return { status: res.status, body: { outcome: res.outcome } };
  }

  if (resolveTenant === undefined) {
    return { status: 404, body: { error: "not_found" } };
  }

  const rawShop = normalizeHeader(headers.get(SHOPIFY_SHOP_DOMAIN_HEADER) ?? undefined);
  const rawHmac = normalizeHeader(headers.get(SHOPIFY_HMAC_HEADER) ?? undefined);
  const rawTopic = normalizeHeader(headers.get(SHOPIFY_TOPIC_HEADER) ?? undefined);
  if (rawShop === null || rawHmac === null || rawTopic === null) {
    return { status: 400, body: { outcome: "missing_headers" } };
  }

  const shopDomain = rawShop.toLowerCase();
  if (!isValidShopDomain(shopDomain)) {
    return { status: 401, body: { outcome: "invalid_signature" } };
  }

  let resolved: WebhookTenantResolution | null;
  try {
    resolved = await resolveTenant({ host, shopDomain });
  } catch {
    return { status: 503, body: { outcome: "tenant_lookup_failed" } };
  }

  if (resolved === null) {
    return { status: 401, body: { outcome: "invalid_signature" } };
  }
  const parsedTenant = TenantIdSchema.safeParse(resolved.tenantId);
  if (!parsedTenant.success || !isStrongSecret(resolved.secret)) {
    return { status: 401, body: { outcome: "invalid_signature" } };
  }
  const tenantId = parsedTenant.data;

  const rawBytes = new Uint8Array(await readBody());
  if (!verifyShopifyWebhookHmac(resolved.secret, rawBytes, rawHmac)) {
    return { status: 401, body: { outcome: "invalid_signature" } };
  }

  let rawText: string;
  try {
    rawText = UTF8.decode(rawBytes);
  } catch {
    return { status: 400, body: { outcome: "malformed" } };
  }

  const topic = rawTopic.toLowerCase();
  if (isPrivacyTopic(topic) || isShopLifecycleTopic(topic)) {
    return { status: 503, body: { outcome: "receiver_unavailable" } };
  }
  if (topic !== "orders/create") {
    return { status: 200, body: { outcome: "unhandled_topic" } };
  }

  // Enforce the workspace's single authoritative host before parsing or outbound ownership checks.
  const authority = await withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      const res = await client.query<{
        host: WebhookHost;
        deployment: string;
        tenantKey: string;
        connection_allows: boolean;
      }>(
        `select t.host, t.deployment, t.tenant_key as "tenantKey", hc.status is not null as connection_allows
         from convert.tenants t
         left join convert.host_connections hc
           on hc.workspace_id = t.workspace_id and hc.host = t.host and hc.deployment = t.deployment
           and hc.status = 'active'
         where t.workspace_id = $1 and t.status = 'active'`,
        [tenantId],
      );
      return res.rows[0] ?? null;
    },
    { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1000 },
  );
  if (authority === null) {
    return { status: 200, body: { outcome: "unknown_tenant" } };
  }
  if (authority.host !== host || !authority.connection_allows) {
    return { status: 200, body: { outcome: "ignored_wrong_host" } };
  }

  let order: OrderCreated;
  try {
    order = parseOrderWebhook(rawText);
  } catch (error) {
    if (error instanceof OrderPayloadError) {
      return { status: 200, body: { outcome: "ignored_malformed" } };
    }
    throw error;
  }

  // Shopify shares one app secret across all shops; always confirm ownership via Admin API.
  const effectiveProof: WebhookShopProof =
    host === "shopify" ? "header_only" : (resolved.proof ?? "header_only");
  if (effectiveProof === "header_only") {
    const ownership = await deps.hostPort.confirmOrderOwnership({
      tenantId,
      orderId: order.orderId,
    });
    if (ownership === "not_found") {
      return { status: 200, body: { outcome: "ignored_foreign_order" } };
    }
    if (ownership === "unavailable") {
      return { status: 500, body: { outcome: "handler_failed" } };
    }
  }

  let result: OrderConsumeResult;
  try {
    result = await consumeOrderCreated(
      {
        pool: deps.pool,
        hostPort: deps.hostPort,
        subjectHashKey: deps.subjectHashKey,
        activeInstall: authority,
        scheduleCopurchaseRefresh: backgroundCopurchaseRefresh(deps.pool, {
          onError: (failure) => {
            deps.telemetry?.recordFailOpen({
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
      return { status: 500, body: { outcome: "handler_failed" } };
    }
    throw error;
  }
  if (result.status === "duplicate") {
    return { status: 200, body: { outcome: "duplicate" } };
  }
  if (result.status === "ignored_redacted_order") {
    return { status: 200, body: { outcome: "ignored_redacted_order" } };
  }
  return {
    status: 200,
    body: {
      outcome: "processed",
      edgesUpdated: result.edgesUpdated,
      attributed: result.attributed,
      rejectedClaims: result.rejectedClaims,
    },
  };
}

const LIFECYCLE_TOPICS = new Set(["app/uninstalled", "shop/redact"]);

function isLifecycleDelivery(headers: Headers): boolean {
  const topic = (headers.get(SHOPIFY_TOPIC_HEADER) ?? headers.get("x-archway-topic") ?? "")
    .trim()
    .toLowerCase();
  return LIFECYCLE_TOPICS.has(topic);
}

/** What a lifecycle event flushes; the snapshot cache's `clear` also empties its linked exposure dedup cache. */
export interface LifecycleCaches {
  readonly activeTenants?: { clear(): void } | undefined;
  readonly snapshotCache?: { clear(): void } | false | undefined;
}

/** Clears every cache a tenant lifecycle change can make stale. Clearing the snapshot cache also clears its listeners. */
export function flushLifecycleCaches({ activeTenants, snapshotCache }: LifecycleCaches): void {
  activeTenants?.clear();
  if (snapshotCache) snapshotCache.clear();
}

/**
 * `activeTenants` and the snapshot cache (with its linked exposure dedup cache) are cleared only after a shop-lifecycle
 * webhook (`app/uninstalled` or `shop/redact`) that succeeded or threw inside a configured receiver (which does not
 * report which tenant). Rejected, unauthenticated and non-lifecycle deliveries never flush them. Another process never
 * sees this webhook: there the dedup cache's revision- and experiment-scoped keys and TTL bound staleness instead.
 */
export function webhooksRoutes(
  deps: ApiDeps,
  activeTenants?: { clear(): void } | undefined,
  snapshotCache?: { clear(): void } | false | undefined,
): Hono {
  const flush = () => flushLifecycleCaches({ activeTenants, snapshotCache });
  const app = new Hono();
  for (const host of ["commerce", "shopify"] as const) {
    app.post(`/${host}`, async (c) => {
      const lifecycle = isLifecycleDelivery(c.req.raw.headers);
      const res = await handleHostWebhook(
        deps,
        host,
        host === "commerce" ? deps.webhooks?.commerceReceiver : deps.webhooks?.shopifyReceiver,
        host === "commerce"
          ? deps.webhooks?.resolveCommerceWebhookTenant
          : deps.webhooks?.resolveShopifyWebhookTenant,
        c.req.raw.headers,
        () => c.req.arrayBuffer(),
        lifecycle ? flush : undefined,
      );
      if (lifecycle && res.status >= 200 && res.status < 300) flush();
      return c.json(res.body, res.status, NO_STORE);
    });
  }
  return app;
}
