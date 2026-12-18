import type { ArchwayEventV1 } from "./events.ts";
import {
  HostPortError,
  MAX_VARIANTS_PER_PRODUCT,
  mergeCatalogVariants,
  type CatalogVariant,
  type ConvertHostPort,
  type HostFailureReason,
  type MetafieldWriteOutcome,
  type OrderMetafieldWrite,
  type OrderOwnership,
} from "./host-port.ts";

export interface CatalogCall {
  readonly variantIds: readonly string[];
  readonly signal: AbortSignal | undefined;
}

export interface CollectionCall {
  readonly collectionIds: readonly string[];
  readonly limitPerCollection: number | undefined;
  readonly signal: AbortSignal | undefined;
}

export interface ProductCall {
  readonly productIds: readonly string[];
  readonly signal: AbortSignal | undefined;
}

export interface InMemoryHostPort extends ConvertHostPort {
  resolveCollectionVariants: NonNullable<ConvertHostPort["resolveCollectionVariants"]>;
  resolveProductVariants: NonNullable<ConvertHostPort["resolveProductVariants"]>;
  readonly collectionCalls: readonly CollectionCall[];
  readonly productCalls: readonly ProductCall[];
  readonly metafieldWrites: readonly OrderMetafieldWrite[];
  readonly events: readonly ArchwayEventV1[];
  readonly catalogCalls: readonly CatalogCall[];
  /** Adds or replaces one catalog variant seen by later `resolveCatalogVariants` calls. */
  upsertCatalogVariant(variant: CatalogVariant): void;
  /** Every later metafield write fails with `reason`; `undefined` restores success. */
  failMetafieldWrites(reason: HostFailureReason | undefined): void;
  /** Every later metafield write answers PENDING_APPROVAL with `requestId`; `undefined` restores success. */
  holdMetafieldWritesForApproval(requestId: string | undefined): void;
  /** Every later metafield write waits `ms` first, to exercise concurrent submissions. */
  delayMetafieldWrites(ms: number): void;
  /** Every later catalog lookup waits `ms` first (or until its signal aborts), to exercise render deadlines. */
  delayCatalog(ms: number): void;
  /** Every later ownership re-read answers `outcome`; `undefined` restores the per-order default. */
  setOrderOwnership(outcome: OrderOwnership | undefined): void;
  /** Every later analytics emit rejects; `false` restores delivery. */
  failAnalytics(fail: boolean): void;
}

export interface InMemoryHostPortOptions {
  readonly catalog?: readonly CatalogVariant[] | undefined;
  /** Orders the fake host does not know (`not_found`); every other order is confirmed. */
  readonly foreignOrderIds?: readonly string[] | undefined;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new HostPortError("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new HostPortError("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** A recording fake of `ConvertHostPort` for tests. It never reaches a live host. */
export function createInMemoryHostPort(options: InMemoryHostPortOptions = {}): InMemoryHostPort {
  const catalog = new Map((options.catalog ?? []).map((v) => [v.variantId, v]));
  const foreign = new Set(options.foreignOrderIds ?? []);
  const metafieldWrites: OrderMetafieldWrite[] = [];
  const events: ArchwayEventV1[] = [];
  const catalogCalls: CatalogCall[] = [];
  const collectionCalls: CollectionCall[] = [];
  const productCalls: ProductCall[] = [];
  let failure: HostFailureReason | undefined;
  let approvalRequestId: string | undefined;
  let metafieldDelayMs = 0;
  let catalogDelayMs = 0;
  let ownership: OrderOwnership | undefined;
  let analyticsFails = false;

  return {
    metafieldWrites,
    events,
    catalogCalls,
    collectionCalls,
    productCalls,
    upsertCatalogVariant(variant) {
      catalog.set(variant.variantId, variant);
    },
    failMetafieldWrites(reason) {
      failure = reason;
    },
    holdMetafieldWritesForApproval(requestId) {
      approvalRequestId = requestId;
    },
    delayMetafieldWrites(ms) {
      metafieldDelayMs = ms;
    },
    delayCatalog(ms) {
      catalogDelayMs = ms;
    },
    setOrderOwnership(outcome) {
      ownership = outcome;
    },
    failAnalytics(fail) {
      analyticsFails = fail;
    },
    async writeOrderMetafield(input): Promise<MetafieldWriteOutcome> {
      if (metafieldDelayMs > 0) {
        await sleep(metafieldDelayMs, undefined);
      }
      if (failure !== undefined) {
        return { status: "failed", reason: failure };
      }
      metafieldWrites.push(input);
      if (approvalRequestId !== undefined) {
        return { status: "pending_approval", requestId: approvalRequestId };
      }
      return { status: "written" };
    },
    async resolveCatalogVariants(input) {
      catalogCalls.push({ variantIds: [...input.variantIds], signal: input.signal });
      if (catalogDelayMs > 0) {
        await sleep(catalogDelayMs, input.signal);
      }
      return input.variantIds.flatMap((id) => {
        const variant = catalog.get(id);
        return variant ? [variant] : [];
      });
    },
    async resolveCollectionVariants(input) {
      collectionCalls.push({
        collectionIds: [...input.collectionIds],
        limitPerCollection: input.limitPerCollection,
        signal: input.signal,
      });
      if (catalogDelayMs > 0) {
        await sleep(catalogDelayMs, input.signal);
      }
      const limit = Math.min(Math.max(1, Math.trunc(input.limitPerCollection ?? 50)), 50);
      const perCollection = [...new Set(input.collectionIds)].slice(0, 10).map((collectionId) => {
        const byProduct = new Map<string, CatalogVariant[]>();
        for (const variant of catalog.values()) {
          if (!variant.collectionIds?.includes(collectionId)) continue;
          byProduct.set(variant.productId, [...(byProduct.get(variant.productId) ?? []), variant]);
        }
        return [...byProduct.values()]
          .flatMap((variants) => variants.slice(0, MAX_VARIANTS_PER_PRODUCT))
          .slice(0, limit)
          .map((variant, position) => ({ manualOrder: position, ...variant }));
      });
      return mergeCatalogVariants(perCollection.flat());
    },
    async resolveProductVariants(input) {
      productCalls.push({ productIds: [...input.productIds], signal: input.signal });
      if (catalogDelayMs > 0) {
        await sleep(catalogDelayMs, input.signal);
      }
      return mergeCatalogVariants(
        [...new Set(input.productIds)]
          .slice(0, 50)
          .flatMap((productId) =>
            [...catalog.values()]
              .filter((variant) => variant.productId === productId)
              .slice(0, MAX_VARIANTS_PER_PRODUCT),
          ),
      );
    },
    async emitAnalyticsEvent(event) {
      if (analyticsFails) {
        throw new Error("analytics sink unavailable");
      }
      events.push(event);
    },
    async confirmOrderOwnership(input) {
      return ownership ?? (foreign.has(input.orderId) ? "not_found" : "confirmed");
    },
  };
}
