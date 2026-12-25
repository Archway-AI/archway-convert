import {
  adminGraphql,
  classifyMutation,
  type AdminError,
  type GrantRef,
  type HostAdapter,
  type ShopDomain,
  type TokenCustody,
} from "@archwayai/host-kit";
import { parseDecimalMoneyToMinorUnits } from "@archwayai/convert-config";
import type { ArchwayEventV1 } from "./events.ts";
import { normalizeOrderId } from "./order-id.ts";
import { shadowWriteOrderMetafield } from "./shadow-fence.ts";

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
  readonly variantTitle?: string | undefined;
  readonly priceCents: number;
  readonly currencyCode: string;
  readonly available: boolean;
  readonly imageUrl?: string | undefined;
  /** Stock on hand, when the host reports it. `null` means untracked. Read by `inventory_level` rules. */
  readonly inventoryQuantity?: number | null | undefined;
  readonly collectionIds?: readonly string[] | undefined;
  /** Position within the queried collection as the host lists it (0-based). Read by `sortBy: "manual"`. */
  readonly manualOrder?: number | undefined;
  /** Host-reported bestseller rank (0 is best), when available. Read by `sortBy: "bestselling"`. */
  readonly bestsellerRank?: number | undefined;
}

/**
 * What a re-read of an order through the tenant's own grant proved. `not_found` is final (the host answered and the
 * order is not this shop's); `unavailable` means the host could not answer now, so the delivery must be retried.
 */
export type OrderOwnership = "confirmed" | "not_found" | "unavailable";

/** The facts about one of the tenant's orders that a checkout caller cannot be trusted to state. */
export interface HostOrderSummary {
  readonly orderId: string;
  /** Unix ms. */
  readonly createdAtMs: number;
  /** Current subtotal in the shop currency's minor units, when the host reported a parseable one. */
  readonly subtotalCents?: number | undefined;
  readonly currencyCode?: string | undefined;
  /** The ordering customer's GID; absent for a guest order. */
  readonly customerId?: string | undefined;
}

export type OrderSummaryResult =
  | { readonly status: "found"; readonly order: HostOrderSummary }
  | { readonly status: "not_found" | "unavailable" };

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
  /**
   * Variants of the products in each collection, each carrying its product's `collectionIds` (always including the
   * queried collection). Bounded: at most 10 collections and `limitPerCollection` (default and maximum 50) variants each, and at most
   * 100 variants per product. Variants carry `manualOrder` (host position) unless the host set one.
   * Optional so external stubs stay compatible; callers treat a missing method as "no collection data".
   */
  resolveCollectionVariants?(input: {
    readonly tenantId: string;
    readonly collectionIds: readonly string[];
    readonly limitPerCollection?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<readonly CatalogVariant[]>;
  /** Variants of the given products (at most 50 products, 100 variants each), in caller order. Unknown products are omitted. */
  resolveProductVariants?(input: {
    readonly tenantId: string;
    readonly productIds: readonly string[];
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
    readonly signal?: AbortSignal | undefined;
  }): Promise<OrderOwnership>;
  /**
   * Reads the order through the tenant's own grant. `not_found` is final; `unavailable` (including an aborted
   * `signal`) says nothing about the order. Optional so external stubs stay compatible.
   */
  getOrderSummary?(input: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<OrderSummaryResult>;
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
  /** When enabled, fences `writeOrderMetafield` through the shadow sink with 0 live host mutations. */
  readonly shadowMode?: boolean | undefined;
  readonly shadowSinkUrl?: string | undefined;
  readonly shadowFetch?: typeof fetch | undefined;
  readonly shadowLog?: ((line: string) => void) | undefined;
}

const METAFIELDS_SET = `mutation ConvertOrderMetafield($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message code } }
}`;

const RESOLVE_VARIANTS = `query ConvertResolveVariants($ids: [ID!]!) {
  shop { currencyCode }
  nodes(ids: $ids) {
    ... on ProductVariant {
      id
      title
      price
      availableForSale
      inventoryQuantity
      image { url }
      product {
        id
        title
        featuredImage { url }
        collections(first: 10) {
          nodes { id }
        }
      }
    }
  }
}`;

const VARIANT_FIELDS = "id title price availableForSale inventoryQuantity image { url }";
const PAGE_INFO = "pageInfo { hasNextPage endCursor }";

const RESOLVE_COLLECTION_VARIANTS = `query ConvertResolveCollectionVariants($ids: [ID!]!, $productLimit: Int!) {
  shop { currencyCode }
  nodes(ids: $ids) {
    ... on Collection {
      id
      products(first: $productLimit) {
        nodes {
          id
          title
          featuredImage { url }
          variants(first: 25) { nodes { ${VARIANT_FIELDS} } ${PAGE_INFO} }
        }
        ${PAGE_INFO}
      }
    }
  }
}`;

const RESOLVE_MORE_COLLECTION_PRODUCTS = `query ConvertResolveMoreCollectionProducts($id: ID!, $productLimit: Int!, $cursor: String!) {
  node(id: $id) {
    ... on Collection {
      products(first: $productLimit, after: $cursor) {
        nodes {
          id
          title
          featuredImage { url }
          variants(first: 25) { nodes { ${VARIANT_FIELDS} } ${PAGE_INFO} }
        }
        ${PAGE_INFO}
      }
    }
  }
}`;

const RESOLVE_PRODUCT_VARIANTS = `query ConvertResolveProductVariants($ids: [ID!]!) {
  shop { currencyCode }
  nodes(ids: $ids) {
    ... on Product {
      id
      title
      featuredImage { url }
      variants(first: 25) { nodes { ${VARIANT_FIELDS} } ${PAGE_INFO} }
    }
  }
}`;

const RESOLVE_MORE_PRODUCT_VARIANTS = `query ConvertResolveMoreProductVariants($id: ID!, $cursor: String!) {
  node(id: $id) {
    ... on Product {
      variants(first: 50, after: $cursor) { nodes { ${VARIANT_FIELDS} } ${PAGE_INFO} }
    }
  }
}`;

const MAX_COLLECTIONS_PER_CALL = 10;
const MAX_PRODUCTS_PER_CALL = 50;
const DEFAULT_LIMIT_PER_COLLECTION = 50;
/** Shopify's per-product variant ceiling; both ports stop here so they answer identically. */
export const MAX_VARIANTS_PER_PRODUCT = 100;
/** Products read per collection in one query (12 x 25 variants keeps a 2-collection query under 1,000 points). */
export const MAX_PRODUCTS_PER_COLLECTION = 12;
/** Products per collection query page; follow-up pages keep each query's cost bounded the same way. */
const PRODUCTS_PER_COLLECTION_PAGE = MAX_PRODUCTS_PER_COLLECTION;
const MAX_COLLECTION_PRODUCT_FOLLOWUP_PAGES = 4;
const MAX_VARIANT_FOLLOWUP_PAGES = 2;
// Chunk sizes keep each Admin GraphQL query's worst-case cost under Shopify's 1,000-point limit.
const VARIANT_IDS_PER_QUERY = 40;
const COLLECTIONS_PER_QUERY = 2;
const PRODUCTS_PER_QUERY = 15;

const CONFIRM_ORDER = `query ConvertConfirmOrder($id: ID!) { order(id: $id) { id } }`;
const ORDER_SUMMARY = `query ConvertOrderSummary($id: ID!) { order(id: $id) { id createdAt currentSubtotalPriceSet { shopMoney { amount currencyCode } } customer { id } } }`;

/** Shopify's title for the only variant of a product without options; it adds nothing to the product title. */
export const DEFAULT_VARIANT_TITLE = "Default Title";

const CATALOG_IMAGE_UNSAFE_RE = /[\p{Cc}\p{Cf}\u2028\u2029\s\\]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu;

/** Accepts only strict `https://` image URLs with no credentials, whitespace, or control chars. */
export function sanitizeCatalogImageUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return undefined;
  if (CATALOG_IMAGE_UNSAFE_RE.test(value)) return undefined;
  if (!URL.canParse(value)) return undefined;
  const parsed = new URL(value);
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hostname === ""
  ) {
    return undefined;
  }
  return value;
}

/** A decimal money string to integer minor units for the shop currency, or undefined. */
function priceToCents(value: unknown, currencyCode: string): number | undefined {
  return typeof value === "string"
    ? parseDecimalMoneyToMinorUnits(value, currencyCode, { roundHalfUp: true })
    : undefined;
}

export function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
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

function parseCollectionIds(product: Record<string, unknown>): string[] | undefined {
  const ids = new Set<string>();
  let present = false;
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.length > 0) ids.add(value);
  };
  const collections = asRecord(product["collections"]);
  if (Array.isArray(collections?.["nodes"])) {
    present = true;
    for (const node of collections["nodes"]) add(asRecord(node)?.["id"]);
  }
  if (Array.isArray(collections?.["edges"])) {
    present = true;
    for (const edge of collections["edges"]) add(asRecord(asRecord(edge)?.["node"])?.["id"]);
  }
  if (Array.isArray(product["collectionIds"])) {
    present = true;
    for (const id of product["collectionIds"]) add(id);
  }
  return present ? [...ids] : undefined;
}

function parseInventoryQuantity(value: unknown): { inventoryQuantity?: number | null } {
  if (value === null) return { inventoryQuantity: null };
  return typeof value === "number" && Number.isSafeInteger(value)
    ? { inventoryQuantity: value }
    : {};
}

const nonNegSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function parseRanking(
  record: Record<string, unknown>,
  product: Record<string, unknown>,
): { manualOrder?: number; bestsellerRank?: number } {
  const manualOrder = nonNegSafeInt(record["manualOrder"] ?? product["manualOrder"]);
  const bestsellerRank = nonNegSafeInt(record["bestsellerRank"] ?? product["bestsellerRank"]);
  return {
    ...(manualOrder === undefined ? {} : { manualOrder }),
    ...(bestsellerRank === undefined ? {} : { bestsellerRank }),
  };
}

function buildVariant(
  record: Record<string, unknown> | undefined,
  product: Record<string, unknown> | undefined,
  currencyCode: string,
  extraCollectionId?: string,
): CatalogVariant | undefined {
  const priceCents = priceToCents(record?.["price"], currencyCode);
  if (
    typeof record?.["id"] !== "string" ||
    typeof product?.["id"] !== "string" ||
    priceCents === undefined
  ) {
    return undefined;
  }
  const productTitle = typeof product["title"] === "string" ? product["title"] : "";
  const rawVariantTitle = typeof record["title"] === "string" ? record["title"].trim() : "";
  const variantTitle =
    rawVariantTitle.length > 0 && rawVariantTitle !== DEFAULT_VARIANT_TITLE ? rawVariantTitle : "";
  const imageUrl =
    sanitizeCatalogImageUrl(asRecord(record["image"])?.["url"]) ??
    sanitizeCatalogImageUrl(asRecord(product["featuredImage"])?.["url"]);
  const parsedCollections = parseCollectionIds(product);
  const collectionIds =
    extraCollectionId === undefined
      ? parsedCollections
      : [...new Set([...(parsedCollections ?? []), extraCollectionId])];
  return {
    variantId: record["id"],
    productId: product["id"],
    title: [productTitle, variantTitle].filter((part) => part.length > 0).join(" - "),
    ...(variantTitle.length > 0 ? { variantTitle } : {}),
    priceCents,
    currencyCode,
    available: record["availableForSale"] === true,
    ...(imageUrl === undefined ? {} : { imageUrl }),
    ...parseInventoryQuantity(record["inventoryQuantity"]),
    ...parseRanking(record, product),
    ...(collectionIds === undefined ? {} : { collectionIds }),
  };
}

function parseVariantNode(node: unknown, currencyCode: string): CatalogVariant | undefined {
  const record = asRecord(node);
  return buildVariant(record, asRecord(record?.["product"]), currencyCode);
}

function parseVariantRecords(
  records: readonly unknown[],
  product: Record<string, unknown> | undefined,
  currencyCode: string,
  extraCollectionId?: string,
): CatalogVariant[] {
  return records.flatMap((variant: unknown) => {
    const parsed = buildVariant(asRecord(variant), product, currencyCode, extraCollectionId);
    return parsed ? [parsed] : [];
  });
}

function productVariantsConnection(product: Record<string, unknown> | undefined) {
  const variants = asRecord(product?.["variants"]);
  const nodes = Array.isArray(variants?.["nodes"]) ? (variants["nodes"] as unknown[]) : [];
  const pageInfo = asRecord(variants?.["pageInfo"]);
  const next =
    pageInfo?.["hasNextPage"] === true && typeof pageInfo["endCursor"] === "string"
      ? pageInfo["endCursor"]
      : undefined;
  return { nodes, next };
}

/** Caller-order dedup of ids, bounded; the order callers pass is the order they get results back in. */
export const boundedIds = (ids: readonly string[], max: number): string[] =>
  [...new Set(ids)].slice(0, max);

export const chunked = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** One entry per `variantId`, in first-seen order, with `collectionIds` unioned across duplicates. */
export function mergeCatalogVariants(
  variants: readonly CatalogVariant[],
): readonly CatalogVariant[] {
  const merged = new Map<string, CatalogVariant>();
  for (const variant of variants) {
    const existing = merged.get(variant.variantId);
    if (!existing) {
      merged.set(variant.variantId, variant);
    } else {
      const variantTitle = existing.variantTitle ?? variant.variantTitle;
      const imageUrl = existing.imageUrl ?? variant.imageUrl;
      const manualOrder = existing.manualOrder ?? variant.manualOrder;
      const bestsellerRank = existing.bestsellerRank ?? variant.bestsellerRank;
      const collectionIds =
        variant.collectionIds === undefined
          ? existing.collectionIds
          : [...new Set([...(existing.collectionIds ?? []), ...variant.collectionIds])];
      merged.set(variant.variantId, {
        ...existing,
        ...(variantTitle === undefined ? {} : { variantTitle }),
        ...(imageUrl === undefined ? {} : { imageUrl }),
        ...(collectionIds === undefined ? {} : { collectionIds }),
        ...(manualOrder === undefined ? {} : { manualOrder }),
        ...(bestsellerRank === undefined ? {} : { bestsellerRank }),
      });
    }
  }
  return [...merged.values()];
}

/** A bounded LRU (`Map` insertion order) whose entries expire; `null` values cache a known-missing answer. */
export class TtlCache<V> {
  readonly #entries = new Map<string, { value: V; expiresAt: number }>();
  readonly #maxEntries: number;

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  get(key: string, currentMs: number): { hit: true; value: V } | { hit: false } {
    const entry = this.#entries.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= currentMs) {
      this.#entries.delete(key);
      return { hit: false };
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return { hit: true, value: entry.value };
  }

  set(key: string, value: V, expiresAt: number): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    } else if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(key, { value, expiresAt });
  }
}

/** The production port: every host call goes through host-kit's adapter, fetch router, and token custody. */
export function createHostKitPort(deps: HostKitPortDeps): ConvertHostPort {
  const admin = deps.admin ?? adminGraphql;
  const catalogTtlMs = Math.max(0, deps.catalogCacheTtlMs ?? 30_000);
  const catalogMaxEntries = Math.max(1, deps.catalogCacheMaxEntries ?? 2048);
  const now = deps.now ?? Date.now;
  // Keyed by `${tenantId}\0${variantId}`; null caches a known-missing variant.
  const catalogCache = new TtlCache<CatalogVariant | null>(catalogMaxEntries);
  const catalogInFlight = new Map<string, Promise<Map<string, CatalogVariant | null>>>();
  // Collection and product expansions are cached per id (never per batch), so cache history cannot change what a
  // caller gets back or in which order.
  const listCache = new TtlCache<readonly CatalogVariant[]>(catalogMaxEntries);
  const listInFlight = new Map<string, Promise<readonly CatalogVariant[]>>();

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

  /** A missing grant or token, a 429/5xx, a network failure or an abort says nothing about the order. */
  async function readOrder(
    tenantId: string,
    orderId: string,
    query: string,
    signal: AbortSignal | undefined,
  ): Promise<
    | { status: "found"; id: string; order: Record<string, unknown> }
    | { status: "not_found" | "unavailable" }
  > {
    const id = normalizeOrderId(orderId);
    if (!id) return { status: "not_found" };
    let res: Awaited<ReturnType<typeof call>>;
    try {
      res = await abortable(call(tenantId, query, { id }), signal);
    } catch {
      return { status: "unavailable" };
    }
    if (typeof res === "string" || !res.ok) return { status: "unavailable" };
    if (Array.isArray(res.value.errors) && res.value.errors.length > 0)
      return { status: "unavailable" };
    const data = asRecord(res.value.data);
    if (data === undefined || !("order" in data)) return { status: "unavailable" };
    const order = data["order"];
    if (order === null) return { status: "not_found" };
    const record = asRecord(order);
    return record?.["id"] === id ? { status: "found", id, order: record } : { status: "not_found" };
  }

  async function fetchNodes(
    tenantId: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<{ currency: string; nodes: readonly unknown[] }> {
    const res = await call(tenantId, query, variables);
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
    return { currency, nodes };
  }

  async function fetchVariantsUncached(
    tenantId: string,
    ids: readonly string[],
  ): Promise<Map<string, CatalogVariant | null>> {
    const resolved = new Map<string, CatalogVariant | null>();
    for (const id of ids) {
      resolved.set(id, null);
    }
    const pages = await Promise.all(
      chunked(ids, VARIANT_IDS_PER_QUERY).map((chunk) =>
        fetchNodes(tenantId, RESOLVE_VARIANTS, { ids: chunk }),
      ),
    );
    for (const { currency, nodes } of pages) {
      for (const node of nodes) {
        const variant = parseVariantNode(node, currency);
        if (variant) {
          resolved.set(variant.variantId, variant);
        }
      }
    }
    return resolved;
  }

  /** The rest of a product's variants after its first page, bounded by `MAX_VARIANTS_PER_PRODUCT` in total. */
  async function expandProductVariants(
    tenantId: string,
    product: Record<string, unknown>,
    currency: string,
    signal: AbortSignal | undefined,
    extraCollectionId?: string,
  ): Promise<CatalogVariant[]> {
    const first = productVariantsConnection(product);
    const records = [...first.nodes];
    let cursor = first.next;
    let pages = 0;
    const seenCursors = new Set<string>();
    const productId = product["id"];
    while (
      cursor !== undefined &&
      records.length < MAX_VARIANTS_PER_PRODUCT &&
      typeof productId === "string" &&
      pages < MAX_VARIANT_FOLLOWUP_PAGES &&
      !seenCursors.has(cursor)
    ) {
      if (signal?.aborted) throw new HostPortError("aborted");
      seenCursors.add(cursor);
      pages += 1;
      const res = await call(tenantId, RESOLVE_MORE_PRODUCT_VARIANTS, { id: productId, cursor });
      if (typeof res === "string") throw new HostPortError(res);
      if (!res.ok) throw new HostPortError(adminFailure(res.error));
      const page = productVariantsConnection(asRecord(asRecord(res.value.data)?.["node"]));
      if (page.nodes.length === 0) break;
      records.push(...page.nodes);
      cursor = page.next;
    }
    return parseVariantRecords(
      records.slice(0, MAX_VARIANTS_PER_PRODUCT),
      product,
      currency,
      extraCollectionId,
    );
  }

  /** Follow-up product pages of one collection, each query bounded at `PRODUCTS_PER_COLLECTION_PAGE`. */
  async function collectionVariants(
    tenantId: string,
    collectionId: string,
    firstProducts: Record<string, unknown> | undefined,
    currency: string,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<CatalogVariant[]> {
    const variants: CatalogVariant[] = [];
    let connection = firstProducts;
    let pages = 0;
    const seenCursors = new Set<string>();
    for (;;) {
      const nodes = Array.isArray(connection?.["nodes"]) ? (connection["nodes"] as unknown[]) : [];
      for (const product of nodes) {
        const record = asRecord(product);
        if (!record || variants.length >= limit) continue;
        variants.push(
          ...(await expandProductVariants(tenantId, record, currency, signal, collectionId)),
        );
      }
      const pageInfo = asRecord(connection?.["pageInfo"]);
      const endCursor = pageInfo?.["endCursor"];
      if (
        variants.length >= limit ||
        nodes.length === 0 ||
        pageInfo?.["hasNextPage"] !== true ||
        typeof endCursor !== "string" ||
        seenCursors.has(endCursor) ||
        pages >= MAX_COLLECTION_PRODUCT_FOLLOWUP_PAGES
      ) {
        break;
      }
      if (signal?.aborted) throw new HostPortError("aborted");
      seenCursors.add(endCursor);
      pages += 1;
      const res = await call(tenantId, RESOLVE_MORE_COLLECTION_PRODUCTS, {
        id: collectionId,
        productLimit: PRODUCTS_PER_COLLECTION_PAGE,
        cursor: endCursor,
      });
      if (typeof res === "string") throw new HostPortError(res);
      if (!res.ok) throw new HostPortError(adminFailure(res.error));
      connection = asRecord(asRecord(asRecord(res.value.data)?.["node"])?.["products"]);
    }
    return variants;
  }

  /**
   * Per-id cached expansion. Only ids the cache and in-flight map cannot answer are fetched (in bounded chunks);
   * the answer is always assembled in the caller's id order.
   */
  async function expandPerId(
    ids: readonly string[],
    keyOf: (id: string) => string,
    chunkSize: number,
    fetchChunk: (chunk: readonly string[]) => Promise<Map<string, readonly CatalogVariant[]>>,
    signal: AbortSignal | undefined,
  ): Promise<readonly (readonly CatalogVariant[])[]> {
    if (signal?.aborted) {
      throw new HostPortError("aborted");
    }
    const answers = new Map<string, readonly CatalogVariant[]>();
    const waiting: Promise<void>[] = [];
    const currentMs = now();
    const toFetch: string[] = [];
    for (const id of ids) {
      if (catalogTtlMs > 0) {
        const cached = listCache.get(keyOf(id), currentMs);
        if (cached.hit) {
          answers.set(id, cached.value);
          continue;
        }
        const inFlight = listInFlight.get(keyOf(id));
        if (inFlight) {
          waiting.push(inFlight.then((value) => void answers.set(id, value)));
          continue;
        }
      }
      toFetch.push(id);
    }
    for (const chunk of chunked(toFetch, chunkSize)) {
      const started = fetchChunk(chunk);
      for (const id of chunk) {
        const key = keyOf(id);
        const forId = started.then((byId) => byId.get(id) ?? []);
        if (catalogTtlMs > 0) {
          const stored = forId.then((value) => {
            listCache.set(key, value, now() + catalogTtlMs);
            return value;
          });
          listInFlight.set(key, stored);
          const cleanup = (): void => {
            if (listInFlight.get(key) === stored) listInFlight.delete(key);
          };
          stored.then(cleanup, cleanup);
          waiting.push(stored.then((value) => void answers.set(id, value)));
        } else {
          waiting.push(forId.then((value) => void answers.set(id, value)));
        }
      }
    }
    await abortable(Promise.all(waiting), signal);
    return ids.map((id) => answers.get(id) ?? []);
  }

  return {
    async writeOrderMetafield(input) {
      if (deps.shadowMode) {
        return shadowWriteOrderMetafield(input, {
          sinkUrl: deps.shadowSinkUrl,
          fetchImpl: deps.shadowFetch,
          log: deps.shadowLog,
        });
      }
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
        const cached = catalogCache.get(`${input.tenantId}\0${id}`, currentMs);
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
              catalogCache.set(`${input.tenantId}\0${id}`, variant, expiresAt);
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

    async resolveCollectionVariants(input) {
      const collectionIds = boundedIds(input.collectionIds, MAX_COLLECTIONS_PER_CALL);
      if (collectionIds.length === 0) {
        return [];
      }
      const limit = Math.min(
        Math.max(1, Math.trunc(input.limitPerCollection ?? DEFAULT_LIMIT_PER_COLLECTION)),
        DEFAULT_LIMIT_PER_COLLECTION,
      );
      const productLimit = Math.min(limit, PRODUCTS_PER_COLLECTION_PAGE);
      const perCollection = await expandPerId(
        collectionIds,
        (id) => `collection\0${input.tenantId}\0${limit}\0${id}`,
        COLLECTIONS_PER_QUERY,
        async (chunk) => {
          const { currency, nodes } = await fetchNodes(
            input.tenantId,
            RESOLVE_COLLECTION_VARIANTS,
            { ids: [...chunk], productLimit },
          );
          const byId = new Map<string, readonly CatalogVariant[]>();
          for (const node of nodes) {
            const collection = asRecord(node);
            const collectionId = collection?.["id"];
            const products = asRecord(collection?.["products"])?.["nodes"];
            if (typeof collectionId !== "string" || !Array.isArray(products)) continue;
            const variants = await collectionVariants(
              input.tenantId,
              collectionId,
              asRecord(collection?.["products"]),
              currency,
              limit,
              input.signal,
            );
            byId.set(
              collectionId,
              variants
                .slice(0, limit)
                .map((variant, position) => ({ manualOrder: position, ...variant })),
            );
          }
          return byId;
        },
        input.signal,
      );
      return mergeCatalogVariants(perCollection.flat());
    },

    async resolveProductVariants(input) {
      const productIds = boundedIds(input.productIds, MAX_PRODUCTS_PER_CALL);
      if (productIds.length === 0) {
        return [];
      }
      const perProduct = await expandPerId(
        productIds,
        (id) => `product\0${input.tenantId}\0${id}`,
        PRODUCTS_PER_QUERY,
        async (chunk) => {
          const { currency, nodes } = await fetchNodes(input.tenantId, RESOLVE_PRODUCT_VARIANTS, {
            ids: [...chunk],
          });
          const byId = new Map<string, readonly CatalogVariant[]>();
          for (const node of nodes) {
            const record = asRecord(node);
            if (typeof record?.["id"] !== "string") continue;
            byId.set(
              record["id"],
              await expandProductVariants(input.tenantId, record, currency, input.signal),
            );
          }
          return byId;
        },
        input.signal,
      );
      return mergeCatalogVariants(perProduct.flat());
    },

    async emitAnalyticsEvent(event) {
      await deps.analytics(event);
    },

    async confirmOrderOwnership(input) {
      const read = await readOrder(input.tenantId, input.orderId, CONFIRM_ORDER, input.signal);
      return read.status === "found" ? "confirmed" : read.status;
    },

    async getOrderSummary(input) {
      const read = await readOrder(input.tenantId, input.orderId, ORDER_SUMMARY, input.signal);
      if (read.status !== "found") return read;
      const { id, order } = read;
      const createdAtMs =
        typeof order["createdAt"] === "string" ? Date.parse(order["createdAt"]) : NaN;
      if (!Number.isFinite(createdAtMs)) return { status: "unavailable" };
      const money = asRecord(asRecord(order["currentSubtotalPriceSet"])?.["shopMoney"]);
      const currencyCode =
        typeof money?.["currencyCode"] === "string" ? money["currencyCode"] : undefined;
      const subtotalCents =
        currencyCode === undefined ? undefined : priceToCents(money?.["amount"], currencyCode);
      const customerId = asRecord(order["customer"])?.["id"];
      return {
        status: "found",
        order: {
          orderId: id,
          createdAtMs,
          ...(subtotalCents !== undefined && { subtotalCents, currencyCode }),
          ...(typeof customerId === "string" && customerId && { customerId }),
        },
      };
    },
  };
}
