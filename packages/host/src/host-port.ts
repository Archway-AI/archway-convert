import {
  adminGraphql,
  classifyMutation,
  type AdminError,
  type GrantRef,
  type HostAdapter,
  type ShopDomain,
  type TokenCustody,
} from "@archwayai/host-kit";
import type { ArchwayEventV1 } from "./events.ts";
import { normalizeOrderId } from "./order-id.ts";

export type MetafieldType = "single_line_text_field" | "json";

export interface OrderMetafieldWrite {
  readonly tenantId: string;
  readonly orderId: string;
  readonly namespace: string;
  readonly key: string;
  readonly value: string;
  readonly type: MetafieldType;
}

export type HostFailureReason =
  | "unknown_tenant"
  | "no_token"
  | "invalid_order_id"
  | "unknown_shop"
  | "http_error"
  | "graphql_error"
  | "network_error"
  | "refused"
  | "aborted";

export type MetafieldWriteOutcome =
  | { readonly status: "written" }
  | { readonly status: "pending_approval"; readonly requestId: string | undefined }
  | { readonly status: "failed"; readonly reason: HostFailureReason };

export interface CatalogVariant {
  readonly variantId: string;
  readonly productId: string;
  readonly title: string;
  readonly priceCents: number;
  readonly currencyCode: string;
  readonly available: boolean;
}

/**
 * What a re-read of an order through the tenant's own grant proved. `not_found` is final (the host answered and the
 * order is not this shop's); `unavailable` means the host could not answer now, so the delivery must be retried.
 */
export type OrderOwnership = "confirmed" | "not_found" | "unavailable";

/** Everything Archway Convert needs from Shopify Plus or Archway Commerce, whichever hosts the tenant. */
export interface ConvertHostPort {
  writeOrderMetafield(input: OrderMetafieldWrite): Promise<MetafieldWriteOutcome>;
  /**
   * Unknown or deleted variants are omitted. Throws `HostPortError` when the host cannot answer, and
   * `HostPortError("aborted")` as soon as `signal` aborts.
   */
  resolveCatalogVariants(input: {
    readonly tenantId: string;
    readonly variantIds: readonly string[];
    readonly signal?: AbortSignal | undefined;
  }): Promise<readonly CatalogVariant[]>;
  emitAnalyticsEvent(event: ArchwayEventV1): Promise<void>;
  /**
   * Re-reads the order through the tenant's own grant. A Shopify webhook signature proves only that the host
   * sent the body, not which shop it belongs to, so a header-only delivery must pass this before it changes data.
   */
  confirmOrderOwnership(input: {
    readonly tenantId: string;
    readonly orderId: string;
  }): Promise<OrderOwnership>;
}

export class HostPortError extends Error {
  readonly reason: HostFailureReason;

  constructor(reason: HostFailureReason) {
    super(`Host call failed: ${reason}`);
    this.name = "HostPortError";
    this.reason = reason;
  }
}

/** The grant a tenant holds on its host: the adapter (Shopify or Commerce), its shop, and the custody key. */
export interface TenantGrant {
  readonly host: HostAdapter;
  readonly shop: ShopDomain;
  readonly grant: GrantRef;
}

export type AdminGraphql = typeof adminGraphql;

export interface HostKitPortDeps {
  readonly resolveGrant: (tenantId: string) => Promise<TenantGrant | undefined>;
  readonly custody: Pick<TokenCustody, "get">;
  readonly analytics: (event: ArchwayEventV1) => Promise<void>;
  /** Defaults to host-kit's `adminGraphql`. Injectable so tests never reach a live host. */
  readonly admin?: AdminGraphql | undefined;
  /** Short-TTL per-variant catalog cache in ms (default 30_000; set 0 to disable). */
  readonly catalogCacheTtlMs?: number | undefined;
  /** Maximum cached `(tenantId, variantId)` catalog entries (default 2048). */
  readonly catalogCacheMaxEntries?: number | undefined;
  /** Clock override for deterministic TTL testing. */
  readonly now?: (() => number) | undefined;
}

const METAFIELDS_SET = `mutation ConvertOrderMetafield($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message code } }
}`;

const RESOLVE_VARIANTS = `query ConvertResolveVariants($ids: [ID!]!) {
  shop { currencyCode }
  nodes(ids: $ids) {
    ... on ProductVariant { id title price availableForSale product { id title } }
  }
}`;

const CONFIRM_ORDER = `query ConvertConfirmOrder($id: ID!) { order(id: $id) { id } }`;

const PRICE_RE = /^(\d{1,15})(?:\.(\d{1,2}))?$/;
/** Shopify's title for the only variant of a product without options; it adds nothing to the product title. */
const DEFAULT_VARIANT_TITLE = "Default Title";

/** A decimal money string to integer cents, or undefined. Never `Number(null) === 0`. */
function priceToCents(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = PRICE_RE.exec(value);
  if (!match) {
    return undefined;
  }
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : undefined;
}

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return work;
  }
  if (signal.aborted) {
    return Promise.reject(new HostPortError("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new HostPortError("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function adminFailure(error: AdminError): HostFailureReason {
  switch (error.kind) {
    case "unknown_shop":
      return "unknown_shop";
    case "http":
      return "http_error";
    case "graphql":
      return "graphql_error";
    case "network":
      return "network_error";
  }
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

function parseVariantNode(node: unknown, currencyCode: string): CatalogVariant | undefined {
  const record = asRecord(node);
  const product = asRecord(record?.["product"]);
  const priceCents = priceToCents(record?.["price"]);
  if (
    typeof record?.["id"] !== "string" ||
    typeof product?.["id"] !== "string" ||
    priceCents === undefined
  ) {
    return undefined;
  }
  const productTitle = typeof product["title"] === "string" ? product["title"] : "";
  const variantTitle =
    typeof record["title"] === "string" && record["title"] !== DEFAULT_VARIANT_TITLE
      ? record["title"]
      : "";
  return {
    variantId: record["id"],
    productId: product["id"],
    title: [productTitle, variantTitle].filter((part) => part.length > 0).join(" - "),
    priceCents,
    currencyCode,
    available: record["availableForSale"] === true,
  };
}

/** The production port: every host call goes through host-kit's adapter, fetch router, and token custody. */
export function createHostKitPort(deps: HostKitPortDeps): ConvertHostPort {
  const admin = deps.admin ?? adminGraphql;
  const catalogTtlMs = Math.max(0, deps.catalogCacheTtlMs ?? 30_000);
  const catalogMaxEntries = Math.max(1, deps.catalogCacheMaxEntries ?? 2048);
  const now = deps.now ?? Date.now;
  // Bounded LRU cache (`Map` insertion order) keyed by `${tenantId}\0${variantId}`; null caches a known-missing variant.
  const catalogCache = new Map<string, { value: CatalogVariant | null; expiresAt: number }>();
  const catalogInFlight = new Map<string, Promise<Map<string, CatalogVariant | null>>>();

  function cacheGet(
    key: string,
    currentMs: number,
  ): { hit: true; value: CatalogVariant | null } | { hit: false } {
    const entry = catalogCache.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= currentMs) {
      catalogCache.delete(key);
      return { hit: false };
    }
    // Refresh LRU recency.
    catalogCache.delete(key);
    catalogCache.set(key, entry);
    return { hit: true, value: entry.value };
  }

  function cacheSet(key: string, value: CatalogVariant | null, expiresAt: number): void {
    if (catalogCache.has(key)) {
      catalogCache.delete(key);
    } else if (catalogCache.size >= catalogMaxEntries) {
      const oldest = catalogCache.keys().next().value;
      if (oldest !== undefined) catalogCache.delete(oldest);
    }
    catalogCache.set(key, { value, expiresAt });
  }

  type Call = Awaited<ReturnType<AdminGraphql>>;
  const call = async (
    tenantId: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Call | HostFailureReason> => {
    const grant = await deps.resolveGrant(tenantId);
    if (!grant) {
      return "unknown_tenant";
    }
    const token = await deps.custody.get(grant.grant);
    if (!token) {
      return "no_token";
    }
    return admin(grant.host, grant.shop, token.accessToken, query, variables);
  };

  async function fetchVariantsUncached(
    tenantId: string,
    ids: readonly string[],
  ): Promise<Map<string, CatalogVariant | null>> {
    const res = await call(tenantId, RESOLVE_VARIANTS, { ids: [...ids] });
    if (typeof res === "string") {
      throw new HostPortError(res);
    }
    if (!res.ok) {
      throw new HostPortError(adminFailure(res.error));
    }
    const data = asRecord(res.value.data);
    const currency = asRecord(data?.["shop"])?.["currencyCode"];
    const nodes = data?.["nodes"];
    if (typeof currency !== "string" || !Array.isArray(nodes)) {
      throw new HostPortError("graphql_error");
    }
    const resolved = new Map<string, CatalogVariant | null>();
    for (const id of ids) {
      resolved.set(id, null);
    }
    for (const node of nodes) {
      const variant = parseVariantNode(node, currency);
      if (variant) {
        resolved.set(variant.variantId, variant);
      }
    }
    return resolved;
  }

  return {
    async writeOrderMetafield(input) {
      const ownerId = normalizeOrderId(input.orderId);
      if (!ownerId) {
        return { status: "failed", reason: "invalid_order_id" };
      }
      const res = await call(input.tenantId, METAFIELDS_SET, {
        metafields: [
          {
            ownerId,
            namespace: input.namespace,
            key: input.key,
            type: input.type,
            value: input.value,
          },
        ],
      });
      if (typeof res === "string") {
        return { status: "failed", reason: res };
      }
      if (!res.ok) {
        return { status: "failed", reason: adminFailure(res.error) };
      }
      const outcome = classifyMutation(res.value, "metafieldsSet");
      switch (outcome.kind) {
        case "done":
          return { status: "written" };
        case "waiting":
          return { status: "pending_approval", requestId: outcome.requestId };
        case "refused":
          return { status: "failed", reason: "refused" };
      }
    },

    async resolveCatalogVariants(input) {
      if (input.variantIds.length === 0) {
        return [];
      }
      if (input.signal?.aborted) {
        throw new HostPortError("aborted");
      }
      if (catalogTtlMs === 0) {
        const fetched = await abortable(
          fetchVariantsUncached(input.tenantId, input.variantIds),
          input.signal,
        );
        const out: CatalogVariant[] = [];
        for (const id of input.variantIds) {
          const variant = fetched.get(id);
          if (variant) out.push(variant);
        }
        return out;
      }

      const currentMs = now();
      const found = new Map<string, CatalogVariant | null>();
      const missing: string[] = [];
      const seenMissing = new Set<string>();
      for (const id of input.variantIds) {
        const cached = cacheGet(`${input.tenantId}\0${id}`, currentMs);
        if (cached.hit) {
          found.set(id, cached.value);
        } else if (!seenMissing.has(id)) {
          seenMissing.add(id);
          missing.push(id);
        }
      }

      if (missing.length > 0) {
        const flightKey = `${input.tenantId}\0${[...missing].toSorted().join("\0")}`;
        let pending = catalogInFlight.get(flightKey);
        if (!pending) {
          pending = fetchVariantsUncached(input.tenantId, missing).then((resolved) => {
            const expiresAt = now() + catalogTtlMs;
            for (const [id, variant] of resolved) {
              cacheSet(`${input.tenantId}\0${id}`, variant, expiresAt);
            }
            return resolved;
          });
          catalogInFlight.set(flightKey, pending);
          const cleanup = (): void => {
            if (catalogInFlight.get(flightKey) === pending) {
              catalogInFlight.delete(flightKey);
            }
          };
          pending.then(cleanup, cleanup);
        }
        const fetched = await abortable(pending, input.signal);
        for (const [id, variant] of fetched) {
          found.set(id, variant);
        }
      }

      const out: CatalogVariant[] = [];
      const emitted = new Set<string>();
      for (const id of input.variantIds) {
        if (emitted.has(id)) continue;
        emitted.add(id);
        const variant = found.get(id);
        if (variant) out.push(variant);
      }
      return out;
    },

    async emitAnalyticsEvent(event) {
      await deps.analytics(event);
    },

    async confirmOrderOwnership(input) {
      const id = normalizeOrderId(input.orderId);
      if (!id) {
        return "not_found";
      }
      // A missing grant or token, a 429/5xx, or a network failure says nothing about the order: retry later.
      const res = await call(input.tenantId, CONFIRM_ORDER, { id });
      if (typeof res === "string" || !res.ok) {
        return "unavailable";
      }
      if (Array.isArray(res.value.errors) && res.value.errors.length > 0) {
        return "unavailable";
      }
      const data = asRecord(res.value.data);
      if (data === undefined || !("order" in data)) {
        return "unavailable";
      }
      const order = data["order"];
      if (order === null) {
        return "not_found";
      }
      return asRecord(order)?.["id"] === id ? "confirmed" : "not_found";
    },
  };
}
