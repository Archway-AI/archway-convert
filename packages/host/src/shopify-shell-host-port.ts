import { createHmac, randomBytes } from "node:crypto";
import {
  ArchwayBrandKitV1Schema,
  validateBrandKitContrast,
  type ArchwayBrandKitV1,
} from "@archwayai/convert-config/schema";
import type { Secret } from "@archwayai/host-kit";
import {
  abortable,
  boundedIds,
  chunked,
  DEFAULT_VARIANT_TITLE,
  HostPortError,
  mergeCatalogVariants,
  sanitizeCatalogImageUrl,
  TtlCache,
  type CatalogVariant,
  type ConvertHostPort,
} from "./host-port.ts";

export const SHOPIFY_SHELL_CATALOG_PATH = "/v1/host/convert/catalog" as const;
export const SHOPIFY_SHELL_CATALOG_SIGNATURE_CONTEXT = "shopify-shell-convert-catalog-v1" as const;
export const MAX_SHOPIFY_SHELL_CATALOG_RESPONSE_BYTES = 512 * 1024;
export const SHOPIFY_SHELL_BRAND_KIT_PATH = "/v1/host/convert/brand-kit" as const;
export const SHOPIFY_SHELL_BRAND_KIT_SIGNATURE_CONTEXT =
  "shopify-shell-convert-brand-kit-v1" as const;
export const MAX_SHOPIFY_SHELL_BRAND_KIT_RESPONSE_BYTES = 64 * 1024;

const DEFAULT_TIMEOUT_MS = 3_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 8_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_CACHE_MAX_ENTRIES = 2_048;

const MAX_COLLECTIONS_PER_CALL = 10;
const MAX_PRODUCTS_PER_CALL = 50;
const DEFAULT_LIMIT_PER_COLLECTION = 50;
const VARIANT_IDS_PER_CALL = 40;
const COLLECTIONS_PER_CALL = 10;
const PRODUCTS_PER_CALL = 15;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029\s]/u;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_HTTP_PORT_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})\/?$/i;
const SHOP_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,19}$/;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

function canonicalShopifyGid(
  kind: "ProductVariant" | "Collection" | "Product",
  id: string,
): string {
  return POSITIVE_INT_RE.test(id) ? `gid://shopify/${kind}/${id}` : id;
}

export interface ShopifyShellCatalogSignInput {
  readonly secret: Secret;
  readonly timestamp: string;
  readonly nonce: string;
  readonly rawBody: string;
}

/**
 * Signs a server-to-server Shopify Shell catalog request:
 * `v2=<hex>` HMAC-SHA256 over
 * `["shopify-shell-convert-catalog-v1", "POST", "/v1/host/convert/catalog", timestamp, nonce, rawBody].join("\n")`.
 */
export function signShopifyShellCatalogRequest(input: ShopifyShellCatalogSignInput): string {
  const hmacHex = createHmac("sha256", input.secret.reveal())
    .update(
      [
        SHOPIFY_SHELL_CATALOG_SIGNATURE_CONTEXT,
        "POST",
        SHOPIFY_SHELL_CATALOG_PATH,
        input.timestamp,
        input.nonce,
        input.rawBody,
      ].join("\n"),
    )
    .digest("hex");
  return `v2=${hmacHex}`;
}

export interface ShopifyShellBrandKitSignInput {
  readonly secret: Secret;
  readonly timestamp: string;
  readonly nonce: string;
  readonly rawBody: string;
}

/**
 * Signs a server-to-server Shopify Shell Brand Kit sync request:
 * `v2=<hex>` HMAC-SHA256 over
 * `["shopify-shell-convert-brand-kit-v1", "POST", "/v1/host/convert/brand-kit", timestamp, nonce, rawBody].join("\n")`.
 */
export function signShopifyShellBrandKitRequest(input: ShopifyShellBrandKitSignInput): string {
  const hmacHex = createHmac("sha256", input.secret.reveal())
    .update(
      [
        SHOPIFY_SHELL_BRAND_KIT_SIGNATURE_CONTEXT,
        "POST",
        SHOPIFY_SHELL_BRAND_KIT_PATH,
        input.timestamp,
        input.nonce,
        input.rawBody,
      ].join("\n"),
    )
    .digest("hex");
  return `v2=${hmacHex}`;
}

/**
 * Validates a Shopify Shell catalog bridge origin. Accepts an `https://` origin (no credentials, path, query, or hash)
 * OR a loopback `http://127.0.0.1:<port>` / `http://localhost:<port>` / `http://[::1]:<port>` origin (allowed even in
 * production for co-hosted loopback deployments).
 */
export function parseShopifyCatalogBridgeUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return undefined;
  if (CONTROL_CHARS_RE.test(raw) || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== "/" ||
    url.hostname === ""
  ) {
    return undefined;
  }
  if (url.protocol === "https:") {
    return raw === url.origin || raw === `${url.origin}/` ? url.origin : undefined;
  }
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    const match = LOOPBACK_HTTP_PORT_RE.exec(raw);
    if (!match) return undefined;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
    if (url.port === "" && port !== 80) return undefined;
    return url.origin;
  }
  return undefined;
}

export interface ShopifyShellCatalogHostPortDeps {
  readonly bridgeOrigin: string;
  readonly secret: Secret;
  readonly resolveShopDomain: (tenantId: string) => Promise<string | undefined>;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly nonce?: (() => string) | undefined;
  /** Clamped to `100..8000` ms. Default `3000`. */
  readonly timeoutMs?: number | undefined;
  /** Short-TTL catalog cache in ms (`0` disables). Default `30_000`. */
  readonly catalogCacheTtlMs?: number | undefined;
  /** Maximum cached entries per cache tier. Default `2048`. */
  readonly catalogCacheMaxEntries?: number | undefined;
  /** Optional delegate for non-catalog methods (`writeOrderMetafield`, `confirmOrderOwnership`, etc.). */
  readonly fallback?: Partial<ConvertHostPort> | undefined;
}

type BridgeCatalogAction = "resolve_variants" | "resolve_collections" | "resolve_products";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const isNonNegSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseBridgeVariant(raw: unknown): CatalogVariant | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const variantId = record["variantId"];
  const productId = record["productId"];
  const title = record["title"];
  const priceCents = record["priceCents"];
  const currencyCode = record["currencyCode"];
  const available = record["available"];
  if (
    typeof variantId !== "string" ||
    variantId.length === 0 ||
    typeof productId !== "string" ||
    productId.length === 0 ||
    typeof title !== "string" ||
    !isNonNegSafeInt(priceCents) ||
    typeof currencyCode !== "string" ||
    !CURRENCY_RE.test(currencyCode) ||
    typeof available !== "boolean"
  ) {
    return undefined;
  }

  let variantTitle: string | undefined;
  if (record["variantTitle"] !== undefined && record["variantTitle"] !== null) {
    if (typeof record["variantTitle"] !== "string") return undefined;
    const trimmed = record["variantTitle"].trim();
    if (trimmed.length > 0 && trimmed !== DEFAULT_VARIANT_TITLE) variantTitle = trimmed;
  }

  let imageUrl: string | undefined;
  if (record["imageUrl"] !== undefined && record["imageUrl"] !== null) {
    if (typeof record["imageUrl"] !== "string") return undefined;
    imageUrl = sanitizeCatalogImageUrl(record["imageUrl"]);
  }

  let inventoryQuantity: number | null | undefined;
  if (record["inventoryQuantity"] !== undefined) {
    if (record["inventoryQuantity"] === null) {
      inventoryQuantity = null;
    } else if (
      typeof record["inventoryQuantity"] === "number" &&
      Number.isSafeInteger(record["inventoryQuantity"])
    ) {
      inventoryQuantity = record["inventoryQuantity"];
    } else {
      return undefined;
    }
  }

  let collectionIds: readonly string[] | undefined;
  if (record["collectionIds"] !== undefined) {
    if (!Array.isArray(record["collectionIds"])) return undefined;
    const ids = new Set<string>();
    for (const id of record["collectionIds"]) {
      if (typeof id !== "string" || id.length === 0) return undefined;
      ids.add(id);
    }
    collectionIds = [...ids];
  }

  let manualOrder: number | undefined;
  if (record["manualOrder"] !== undefined) {
    if (!isNonNegSafeInt(record["manualOrder"])) return undefined;
    manualOrder = record["manualOrder"];
  }

  let bestsellerRank: number | undefined;
  if (record["bestsellerRank"] !== undefined) {
    if (!isNonNegSafeInt(record["bestsellerRank"])) return undefined;
    bestsellerRank = record["bestsellerRank"];
  }

  return {
    variantId,
    productId,
    title,
    ...(variantTitle === undefined ? {} : { variantTitle }),
    priceCents,
    currencyCode,
    available,
    ...(imageUrl === undefined ? {} : { imageUrl }),
    ...(inventoryQuantity === undefined ? {} : { inventoryQuantity }),
    ...(collectionIds === undefined ? {} : { collectionIds }),
    ...(manualOrder === undefined ? {} : { manualOrder }),
    ...(bestsellerRank === undefined ? {} : { bestsellerRank }),
  };
}

function parseBridgeResponse(parsed: unknown): readonly CatalogVariant[] {
  const body = asRecord(parsed);
  if (!body) throw new HostPortError("graphql_error");
  if (body["status"] === "refused") {
    if (body["reason"] === "not_installed") throw new HostPortError("no_token");
    if (body["reason"] === "missing_scope") throw new HostPortError("refused");
    throw new HostPortError("graphql_error");
  }
  if (body["status"] !== "ok" || !Array.isArray(body["variants"])) {
    throw new HostPortError("graphql_error");
  }
  const variants: CatalogVariant[] = [];
  for (const item of body["variants"]) {
    const parsedVariant = parseBridgeVariant(item);
    if (!parsedVariant) throw new HostPortError("graphql_error");
    variants.push(parsedVariant);
  }
  return variants;
}

async function readBoundedBytes(
  response: Response,
  callerSignal: AbortSignal | undefined,
  maxBytes = MAX_SHOPIFY_SHELL_CATALOG_RESPONSE_BYTES,
): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsedLength = Number(declared);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new HostPortError("graphql_error");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch {
      throw new HostPortError(callerSignal?.aborted ? "aborted" : "network_error");
    }
    if (buffer.byteLength > maxBytes) {
      throw new HostPortError("graphql_error");
    }
    return new Uint8Array(buffer);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new HostPortError("graphql_error");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HostPortError) throw error;
    throw new HostPortError(callerSignal?.aborted ? "aborted" : "network_error");
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function clampTimeoutMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(requested)));
}

/**
 * Live server-to-server `ConvertHostPort` backed by the flagship Shopify App catalog bridge
 * (`POST ${bridgeOrigin}/v1/host/convert/catalog`). Caches catalog lookups per `tenantId` with bounded LRU and
 * single-flight coalescing so tenants never share entries and error responses are never cached.
 */
export function createShopifyShellCatalogHostPort(
  deps: ShopifyShellCatalogHostPortDeps,
): ConvertHostPort {
  const origin = parseShopifyCatalogBridgeUrl(deps.bridgeOrigin);
  if (!origin) {
    throw new RangeError(
      "bridgeOrigin must be an https:// origin or loopback http:// origin with an explicit port",
    );
  }
  if (deps.secret.reveal().trim().length === 0) {
    throw new RangeError("secret must be non-empty");
  }

  const endpoint = `${origin}${SHOPIFY_SHELL_CATALOG_PATH}`;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const nextNonce = deps.nonce ?? (() => randomBytes(16).toString("hex"));
  const timeoutMs = clampTimeoutMs(deps.timeoutMs);
  const catalogTtlMs = Math.max(0, deps.catalogCacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const catalogMaxEntries = Math.max(1, deps.catalogCacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES);

  // Keyed by `${tenantId}\0${variantId}`; null caches a known-missing variant.
  const catalogCache = new TtlCache<CatalogVariant | null>(catalogMaxEntries);
  const catalogInFlight = new Map<string, Promise<Map<string, CatalogVariant | null>>>();
  const listCache = new TtlCache<readonly CatalogVariant[]>(catalogMaxEntries);
  const listInFlight = new Map<string, Promise<readonly CatalogVariant[]>>();

  async function resolveTenantShop(
    tenantId: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    if (signal?.aborted) throw new HostPortError("aborted");
    let rawShop: string | undefined;
    try {
      rawShop = await abortable(deps.resolveShopDomain(tenantId), signal);
    } catch (error) {
      if (error instanceof HostPortError) throw error;
      throw new HostPortError(signal?.aborted ? "aborted" : "network_error");
    }
    if (rawShop === undefined) throw new HostPortError("unknown_tenant");
    const domain = rawShop.trim().toLowerCase();
    if (!SHOP_DOMAIN_RE.test(domain)) throw new HostPortError("unknown_shop");
    return domain;
  }

  async function postCatalog(
    tenantId: string,
    action: BridgeCatalogAction,
    ids: readonly string[],
    signal: AbortSignal | undefined,
    limitPerCollection?: number,
  ): Promise<readonly CatalogVariant[]> {
    const shopDomain = await resolveTenantShop(tenantId, signal);
    const rawBody = JSON.stringify({
      shopDomain,
      action,
      ids,
      ...(limitPerCollection !== undefined ? { limitPerCollection } : {}),
    });
    const timestamp = String(Math.floor(now() / 1000));
    const nonce = nextNonce();
    const signature = signShopifyShellCatalogRequest({
      secret: deps.secret,
      timestamp,
      nonce,
      rawBody,
    });

    if (signal?.aborted) throw new HostPortError("aborted");
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-nonce": nonce,
          "x-archway-signature": signature,
        },
        body: rawBody,
        redirect: "error",
        signal: combinedSignal,
      });
    } catch {
      throw new HostPortError(signal?.aborted ? "aborted" : "network_error");
    }

    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      throw new HostPortError("http_error");
    }

    const bytes = await readBoundedBytes(response, signal);
    let parsed: unknown;
    try {
      parsed = JSON.parse(UTF8_FATAL.decode(bytes));
    } catch {
      throw new HostPortError("graphql_error");
    }
    return parseBridgeResponse(parsed);
  }

  async function fetchVariantsUncached(
    tenantId: string,
    ids: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<Map<string, CatalogVariant | null>> {
    const resolved = new Map<string, CatalogVariant | null>();
    for (const id of ids) resolved.set(canonicalShopifyGid("ProductVariant", id), null);
    const pages = await Promise.all(
      chunked(ids, VARIANT_IDS_PER_CALL).map((chunk) =>
        postCatalog(tenantId, "resolve_variants", chunk, signal),
      ),
    );
    for (const page of pages) {
      for (const variant of page) {
        resolved.set(canonicalShopifyGid("ProductVariant", variant.variantId), variant);
      }
    }
    return resolved;
  }

  async function expandPerId(
    ids: readonly string[],
    keyOf: (id: string) => string,
    chunkSize: number,
    fetchChunk: (
      chunk: readonly string[],
      chunkSignal: AbortSignal | undefined,
    ) => Promise<Map<string, readonly CatalogVariant[]>>,
    signal: AbortSignal | undefined,
  ): Promise<readonly (readonly CatalogVariant[])[]> {
    if (signal?.aborted) throw new HostPortError("aborted");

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
          waiting.push(
            inFlight
              .catch(async (error: unknown) => {
                // If a coalesced peer aborted its own signal, retry on our own signal.
                if (
                  error instanceof HostPortError &&
                  error.reason === "aborted" &&
                  !signal?.aborted
                ) {
                  const retried = await fetchChunk([id], signal);
                  const value = retried.get(id) ?? [];
                  listCache.set(keyOf(id), value, now() + catalogTtlMs);
                  return value;
                }
                throw error;
              })
              .then((value) => void answers.set(id, value)),
          );
          continue;
        }
      }
      toFetch.push(id);
    }

    for (const chunk of chunked(toFetch, chunkSize)) {
      const started = fetchChunk(chunk, signal);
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

  const getOrderSummary = deps.fallback?.getOrderSummary?.bind(deps.fallback);

  return {
    async writeOrderMetafield(input) {
      if (deps.fallback?.writeOrderMetafield) {
        return deps.fallback.writeOrderMetafield(input);
      }
      return { status: "failed", reason: "no_token" };
    },

    async resolveCatalogVariants(input) {
      if (input.variantIds.length === 0) return [];
      if (input.signal?.aborted) throw new HostPortError("aborted");

      if (catalogTtlMs === 0) {
        const fetched = await fetchVariantsUncached(input.tenantId, input.variantIds, input.signal);
        const out: CatalogVariant[] = [];
        const emitted = new Set<string>();
        for (const id of input.variantIds) {
          const canonicalId = canonicalShopifyGid("ProductVariant", id);
          if (emitted.has(canonicalId)) continue;
          emitted.add(canonicalId);
          const variant = fetched.get(canonicalId);
          if (variant) out.push(variant);
        }
        return out;
      }

      const currentMs = now();
      const found = new Map<string, CatalogVariant | null>();
      const missing: string[] = [];
      const seenMissing = new Set<string>();
      for (const id of input.variantIds) {
        const canonicalId = canonicalShopifyGid("ProductVariant", id);
        const cached = catalogCache.get(`${input.tenantId}\0${canonicalId}`, currentMs);
        if (cached.hit) {
          found.set(canonicalId, cached.value);
        } else if (!seenMissing.has(canonicalId)) {
          seenMissing.add(canonicalId);
          missing.push(canonicalId);
        }
      }

      if (missing.length > 0) {
        const flightKey = `${input.tenantId}\0${[...missing].toSorted().join("\0")}`;
        let pending = catalogInFlight.get(flightKey);
        const joinedExisting = pending !== undefined;
        if (!pending) {
          pending = fetchVariantsUncached(input.tenantId, missing, input.signal).then(
            (resolved) => {
              const expiresAt = now() + catalogTtlMs;
              for (const [id, variant] of resolved) {
                catalogCache.set(`${input.tenantId}\0${id}`, variant, expiresAt);
              }
              return resolved;
            },
          );
          catalogInFlight.set(flightKey, pending);
          const cleanup = (): void => {
            if (catalogInFlight.get(flightKey) === pending) {
              catalogInFlight.delete(flightKey);
            }
          };
          pending.then(cleanup, cleanup);
        }

        let fetched: Map<string, CatalogVariant | null>;
        try {
          fetched = await abortable(pending, input.signal);
        } catch (error) {
          if (
            joinedExisting &&
            error instanceof HostPortError &&
            error.reason === "aborted" &&
            !input.signal?.aborted
          ) {
            fetched = await fetchVariantsUncached(input.tenantId, missing, input.signal);
            const expiresAt = now() + catalogTtlMs;
            for (const [id, variant] of fetched) {
              catalogCache.set(`${input.tenantId}\0${id}`, variant, expiresAt);
            }
          } else {
            throw error;
          }
        }
        for (const [id, variant] of fetched) {
          found.set(id, variant);
        }
      }

      const out: CatalogVariant[] = [];
      const emitted = new Set<string>();
      for (const id of input.variantIds) {
        const canonicalId = canonicalShopifyGid("ProductVariant", id);
        if (emitted.has(canonicalId)) continue;
        emitted.add(canonicalId);
        const variant = found.get(canonicalId);
        if (variant) out.push(variant);
      }
      return out;
    },

    async resolveCollectionVariants(input) {
      const collectionIds = boundedIds(
        input.collectionIds.map((id) => canonicalShopifyGid("Collection", id)),
        MAX_COLLECTIONS_PER_CALL,
      );
      if (collectionIds.length === 0) return [];
      const limit = Math.min(
        Math.max(1, Math.trunc(input.limitPerCollection ?? DEFAULT_LIMIT_PER_COLLECTION)),
        DEFAULT_LIMIT_PER_COLLECTION,
      );

      const perCollection = await expandPerId(
        collectionIds,
        (id) => `collection\0${input.tenantId}\0${limit}\0${id}`,
        COLLECTIONS_PER_CALL,
        async (chunk, chunkSignal) => {
          const variants = await postCatalog(
            input.tenantId,
            "resolve_collections",
            chunk,
            chunkSignal,
            limit,
          );
          const byId = new Map<string, CatalogVariant[]>();
          for (const collectionId of chunk) byId.set(collectionId, []);
          for (const variant of variants) {
            if (chunk.length === 1) {
              const onlyId = chunk[0]!;
              const collectionList = variant.collectionIds?.includes(onlyId)
                ? variant.collectionIds
                : [...(variant.collectionIds ?? []), onlyId];
              const list = byId.get(onlyId)!;
              if (list.length < limit) {
                list.push({ manualOrder: list.length, ...variant, collectionIds: collectionList });
              }
            } else {
              for (const collectionId of chunk) {
                if (variant.collectionIds?.includes(collectionId)) {
                  const list = byId.get(collectionId)!;
                  if (list.length < limit) {
                    list.push({ manualOrder: list.length, ...variant });
                  }
                }
              }
            }
          }
          return byId;
        },
        input.signal,
      );

      return mergeCatalogVariants(perCollection.flat());
    },

    async resolveProductVariants(input) {
      const productIds = boundedIds(
        input.productIds.map((id) => canonicalShopifyGid("Product", id)),
        MAX_PRODUCTS_PER_CALL,
      );
      if (productIds.length === 0) return [];

      const perProduct = await expandPerId(
        productIds,
        (id) => `product\0${input.tenantId}\0${id}`,
        PRODUCTS_PER_CALL,
        async (chunk, chunkSignal) => {
          const variants = await postCatalog(
            input.tenantId,
            "resolve_products",
            chunk,
            chunkSignal,
          );
          const byId = new Map<string, CatalogVariant[]>();
          for (const productId of chunk) byId.set(productId, []);
          for (const variant of variants) {
            const list = byId.get(variant.productId);
            if (list) list.push(variant);
          }
          return byId;
        },
        input.signal,
      );

      return mergeCatalogVariants(perProduct.flat());
    },

    async emitAnalyticsEvent(event) {
      if (deps.fallback?.emitAnalyticsEvent) {
        return deps.fallback.emitAnalyticsEvent(event);
      }
      throw new HostPortError("refused");
    },

    async confirmOrderOwnership(input) {
      if (deps.fallback?.confirmOrderOwnership) {
        return deps.fallback.confirmOrderOwnership(input);
      }
      return "unavailable";
    },

    // Left out when nothing can answer it: callers then check the order with `confirmOrderOwnership` instead.
    ...(getOrderSummary ? { getOrderSummary: (input) => getOrderSummary(input) } : {}),
  };
}

export interface SyncConvertBrandKitInput {
  readonly bridgeOrigin: string;
  readonly secret: Secret;
  readonly shopDomain: string;
  readonly brandKit: ArchwayBrandKitV1 | null;
  readonly pageKey?: string | undefined;
  readonly revision?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly nonce?: (() => string) | undefined;
  /** Clamped to `100..8000` ms. Default `3000`. */
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type SyncConvertBrandKitErrorCode =
  | "invalid_bridge_origin"
  | "invalid_secret"
  | "invalid_shop_domain"
  | "invalid_brand_kit"
  | "aborted"
  | "timeout"
  | "network_error"
  | "http_error"
  | "not_installed"
  | "missing_scope"
  | "refused"
  | "invalid_response";

export type SyncConvertBrandKitResult =
  | { readonly ok: true; readonly status: number }
  | { readonly ok: false; readonly code: SyncConvertBrandKitErrorCode };

const BRAND_KIT_PAGE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const BRAND_KIT_REVISION_RE = /^cfg_[0-9a-f]{16}$/;

/**
 * Opt-in signed server-to-server helper that syncs a Convert Brand Kit (or `null` to reset to
 * auto-match store theme CSS) to the configured Shopify Shell bridge (`POST /v1/host/convert/brand-kit`).
 * Validates origin, shop domain, and Brand Kit before sending, never logs raw tokens, and never throws.
 */
export async function syncConvertBrandKitToShopifyShell(
  input: SyncConvertBrandKitInput,
): Promise<SyncConvertBrandKitResult> {
  const origin = parseShopifyCatalogBridgeUrl(input.bridgeOrigin);
  if (!origin) return { ok: false, code: "invalid_bridge_origin" };

  let revealedSecret: string;
  try {
    revealedSecret = input.secret.reveal();
  } catch {
    return { ok: false, code: "invalid_secret" };
  }
  if (typeof revealedSecret !== "string" || revealedSecret.trim().length === 0) {
    return { ok: false, code: "invalid_secret" };
  }

  if (typeof input.shopDomain !== "string") return { ok: false, code: "invalid_shop_domain" };
  const shopDomain = input.shopDomain.trim().toLowerCase();
  if (!SHOP_DOMAIN_RE.test(shopDomain)) return { ok: false, code: "invalid_shop_domain" };

  let validatedBrandKit: ArchwayBrandKitV1 | null = null;
  if (input.brandKit !== null) {
    const parsedKit = ArchwayBrandKitV1Schema.safeParse(input.brandKit);
    if (
      !parsedKit.success ||
      parsedKit.data.mode === "auto_theme" ||
      !validateBrandKitContrast(parsedKit.data).ok
    ) {
      return { ok: false, code: "invalid_brand_kit" };
    }
    validatedBrandKit = parsedKit.data;
  }

  if (
    input.pageKey !== undefined &&
    (typeof input.pageKey !== "string" || !BRAND_KIT_PAGE_KEY_RE.test(input.pageKey))
  ) {
    return { ok: false, code: "invalid_brand_kit" };
  }
  if (
    input.revision !== undefined &&
    (typeof input.revision !== "string" || !BRAND_KIT_REVISION_RE.test(input.revision))
  ) {
    return { ok: false, code: "invalid_brand_kit" };
  }

  if (input.signal?.aborted) return { ok: false, code: "aborted" };

  const payload: Record<string, unknown> = {
    shopDomain,
    brandKit: validatedBrandKit,
    ...(input.pageKey !== undefined ? { pageKey: input.pageKey } : {}),
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
  };
  const rawBody = JSON.stringify(payload);
  const now = input.now ?? Date.now;
  const nextNonce = input.nonce ?? (() => randomBytes(16).toString("hex"));
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const timeoutMs = clampTimeoutMs(input.timeoutMs);

  const timestamp = String(Math.floor(now() / 1000));
  const nonce = nextNonce();
  const signature = signShopifyShellBrandKitRequest({
    secret: input.secret,
    timestamp,
    nonce,
    rawBody,
  });

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = input.signal
    ? AbortSignal.any([timeoutSignal, input.signal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await fetchImpl(`${origin}${SHOPIFY_SHELL_BRAND_KIT_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-archway-timestamp": timestamp,
        "x-archway-nonce": nonce,
        "x-archway-signature": signature,
      },
      body: rawBody,
      redirect: "error",
      signal: combinedSignal,
    });
  } catch {
    if (input.signal?.aborted) return { ok: false, code: "aborted" };
    if (timeoutSignal.aborted) return { ok: false, code: "timeout" };
    return { ok: false, code: "network_error" };
  }

  const parseRefusedCode = (
    body: Readonly<Record<string, unknown>> | undefined,
  ): "not_installed" | "missing_scope" | "refused" | null => {
    if (!body || body["status"] !== "refused") return null;
    if (body["reason"] === "not_installed") return "not_installed";
    if (body["reason"] === "missing_scope") return "missing_scope";
    return "refused";
  };

  if (response.status >= 400 && response.status < 500) {
    let errorBytes: Uint8Array;
    try {
      errorBytes = await readBoundedBytes(
        response,
        combinedSignal,
        MAX_SHOPIFY_SHELL_BRAND_KIT_RESPONSE_BYTES,
      );
    } catch {
      if (input.signal?.aborted) return { ok: false, code: "aborted" };
      if (timeoutSignal.aborted) return { ok: false, code: "timeout" };
      return { ok: false, code: "http_error" };
    }
    try {
      const errorBody = asRecord(JSON.parse(UTF8_FATAL.decode(errorBytes)));
      const refusedCode = parseRefusedCode(errorBody);
      if (refusedCode !== null) return { ok: false, code: refusedCode };
    } catch {
      // Non-JSON or malformed 4xx bodies fall back to generic http_error.
    }
    return { ok: false, code: "http_error" };
  }

  if (response.status < 200 || response.status >= 300) {
    void response.body?.cancel().catch(() => {});
    return { ok: false, code: "http_error" };
  }

  if (response.status === 204) {
    return { ok: true, status: 204 };
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBytes(
      response,
      combinedSignal,
      MAX_SHOPIFY_SHELL_BRAND_KIT_RESPONSE_BYTES,
    );
  } catch (error) {
    if (input.signal?.aborted) return { ok: false, code: "aborted" };
    if (timeoutSignal.aborted) return { ok: false, code: "timeout" };
    if (error instanceof HostPortError) {
      if (error.reason === "aborted") return { ok: false, code: "aborted" };
      if (error.reason === "network_error") return { ok: false, code: "network_error" };
    }
    return { ok: false, code: "invalid_response" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8_FATAL.decode(bytes));
  } catch {
    return { ok: false, code: "invalid_response" };
  }

  const body = asRecord(parsed);
  if (!body) return { ok: false, code: "invalid_response" };
  if (body["status"] === "ok") {
    return { ok: true, status: response.status };
  }
  const refusedCode = parseRefusedCode(body);
  if (refusedCode !== null) {
    return { ok: false, code: refusedCode };
  }
  return { ok: false, code: "invalid_response" };
}
