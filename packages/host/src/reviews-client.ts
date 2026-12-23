import { isIP } from "node:net";
import { z } from "zod";
import { isBlockedAddress } from "./sinks/http-guard.ts";

/**
 * Reads verified star ratings from the sibling `archway-reviews` app so offers can show social proof. It fails
 * open: every lookup settles within `timeoutMs` (at most 150 ms) and a timeout, HTTP error, malformed body or
 * network error yields no proof for the affected products. It never throws and never holds up an offer.
 */

export const REVIEWS_MAX_TIMEOUT_MS = 150;
export const REVIEWS_BATCH_SIZE = 50;
export const REVIEW_SNIPPET_MAX_CHARS = 140;
const MAX_RESPONSE_CHARS = 256 * 1024;
const MAX_ID_CHARS = 256;
const SUMMARY_PATH = "v1/widgets/summary";

export interface ReviewSummary {
  readonly productId: string;
  readonly averageRating: number;
  readonly reviewCount: number;
  readonly verifiedSnippet?: string | undefined;
}

export type ReviewSummaryMap = Readonly<Record<string, ReviewSummary>>;

export type ReviewsFailureReason =
  "timeout" | "http_error" | "malformed_response" | "network_error";

export interface ReviewsProofStats {
  readonly requests: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly failures: number;
  readonly failuresByReason: Readonly<Record<ReviewsFailureReason, number>>;
  readonly cacheEntries: number;
  /** Set when the client was built with an unusable configuration; every lookup then returns `{}`. */
  readonly disabledReason?: "invalid_api_base_url" | "invalid_tenant_id" | undefined;
}

export interface ReviewsProofClient {
  readonly enabled: boolean;
  /** Never throws. Products without proof, or whose lookup failed, are absent from the map. */
  getSummaries(productIds: readonly string[]): Promise<ReviewSummaryMap>;
  stats(): ReviewsProofStats;
}

export interface ReviewsProofClientOptions {
  readonly apiBaseUrl: string;
  readonly tenantId: string;
  /** Total deadline for one lookup, every batch included. Defaults to 150 ms and is capped at 150 ms. */
  readonly timeoutMs?: number | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly maxCacheEntries?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly nowMs?: (() => number) | undefined;
  /** Tests only: also accept `http://` on `localhost`, `127.0.0.1` or `[::1]`. */
  readonly allowInsecureLoopbackForTests?: boolean | undefined;
}

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const CONTROL_CHARS_GLOBAL_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

/**
 * Reduces review text to plain text: script and style bodies, tags, stray angle brackets, entities other than a
 * few harmless ones, and control or format characters are removed, whitespace collapses, and the result is cut to
 * 140 characters. Returns `undefined` when nothing readable is left.
 */
export function sanitizeReviewSnippet(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const text = raw
    .slice(0, 4096)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>?/g, " ")
    .replace(/[<>]/g, " ")
    .replace(/&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/gi, (entity) => {
      return ENTITIES[entity.toLowerCase()] ?? " ";
    })
    .replace(CONTROL_CHARS_GLOBAL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length === 0) {
    return undefined;
  }
  const chars = Array.from(text);
  return chars.length <= REVIEW_SNIPPET_MAX_CHARS
    ? text
    : `${chars
        .slice(0, REVIEW_SNIPPET_MAX_CHARS - 1)
        .join("")
        .trimEnd()}\u2026`;
}

function isValidId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_CHARS &&
    value.trim() === value &&
    !CONTROL_CHARS_RE.test(value)
  );
}

const summarySchema = z.object({
  productId: z.string().refine(isValidId),
  averageRating: z.number().finite().min(0).max(5),
  reviewCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  verifiedSnippet: z.unknown().optional(),
});

const responseSchema = z.object({
  summaries: z.array(summarySchema).max(REVIEWS_BATCH_SIZE),
});

function parseApiBaseUrl(raw: string, allowLoopback: boolean): URL | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 2048 ||
    CONTROL_CHARS_RE.test(raw)
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.+$/, "");
  const loopback = LOOPBACK_HOSTS.has(host);
  if (allowLoopback && loopback && (url.protocol === "http:" || url.protocol === "https:")) {
    return url;
  }
  if (
    url.protocol !== "https:" ||
    host.length === 0 ||
    host === "localhost" ||
    host.endsWith(".localhost")
  ) {
    return null;
  }
  if (isIP(host) !== 0 && isBlockedAddress(host)) {
    return null;
  }
  if (isIP(host) === 0 && !host.includes(".")) {
    return null;
  }
  return url;
}

function resolveTimeoutMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return REVIEWS_MAX_TIMEOUT_MS;
  }
  return Math.min(Math.ceil(requested), REVIEWS_MAX_TIMEOUT_MS);
}

function positiveInt(requested: number | undefined, fallback: number): number {
  return requested !== undefined && Number.isFinite(requested) && requested >= 1
    ? Math.floor(requested)
    : fallback;
}

class BatchFailure extends Error {
  readonly reason: ReviewsFailureReason;
  constructor(reason: ReviewsFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

interface CacheEntry {
  readonly summary: ReviewSummary | null;
  readonly expiresAtMs: number;
}

export function createReviewsProofClient(options: ReviewsProofClientOptions): ReviewsProofClient {
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const cacheTtlMs = positiveInt(options.cacheTtlMs, 60_000);
  const maxCacheEntries = positiveInt(options.maxCacheEntries, 2_000);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? Date.now;
  const base = parseApiBaseUrl(options.apiBaseUrl, options.allowInsecureLoopbackForTests === true);
  const endpoint =
    base === null
      ? null
      : new URL(SUMMARY_PATH, base.href.endsWith("/") ? base.href : `${base.href}/`);
  const disabledReason =
    endpoint === null
      ? ("invalid_api_base_url" as const)
      : isValidId(options.tenantId) && options.tenantId.length <= 128
        ? undefined
        : ("invalid_tenant_id" as const);

  const cache = new Map<string, CacheEntry>();
  const failuresByReason: Record<ReviewsFailureReason, number> = {
    timeout: 0,
    http_error: 0,
    malformed_response: 0,
    network_error: 0,
  };
  let requests = 0;
  let cacheHits = 0;
  let cacheMisses = 0;

  function cached(productId: string, now: number): CacheEntry | undefined {
    const entry = cache.get(productId);
    if (entry === undefined) {
      return undefined;
    }
    cache.delete(productId);
    if (entry.expiresAtMs <= now) {
      return undefined;
    }
    cache.set(productId, entry);
    return entry;
  }

  function remember(productId: string, summary: ReviewSummary | null): void {
    cache.delete(productId);
    cache.set(productId, { summary, expiresAtMs: nowMs() + cacheTtlMs });
    while (cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      cache.delete(oldest);
    }
  }

  async function fetchBatch(target: URL, ids: readonly string[], signal: AbortSignal) {
    requests += 1;
    let response: Response;
    try {
      response = await fetchImpl(target, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-tenant-id": options.tenantId,
        },
        body: JSON.stringify({ productIds: ids }),
      });
    } catch {
      throw new BatchFailure(signal.aborted ? "timeout" : "network_error");
    }
    if (response.status < 200 || response.status >= 300) {
      void response.body?.cancel().catch(() => undefined);
      throw new BatchFailure("http_error");
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new BatchFailure(signal.aborted ? "timeout" : "network_error");
    }
    if (text.length > MAX_RESPONSE_CHARS) {
      throw new BatchFailure("malformed_response");
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new BatchFailure("malformed_response");
    }
    const parsed = responseSchema.safeParse(json);
    if (!parsed.success) {
      throw new BatchFailure("malformed_response");
    }
    const wanted = new Set(ids);
    const found = new Map<string, ReviewSummary>();
    for (const entry of parsed.data.summaries) {
      if (!wanted.has(entry.productId)) {
        continue;
      }
      const snippet = sanitizeReviewSnippet(entry.verifiedSnippet);
      found.set(entry.productId, {
        productId: entry.productId,
        averageRating: entry.averageRating,
        reviewCount: entry.reviewCount,
        ...(snippet === undefined ? {} : { verifiedSnippet: snippet }),
      });
    }
    return found;
  }

  function recordFailure(reason: ReviewsFailureReason): void {
    failuresByReason[reason] += 1;
  }

  async function lookup(productIds: readonly string[]): Promise<ReviewSummaryMap> {
    const result: Record<string, ReviewSummary> = {};
    if (disabledReason !== undefined || endpoint === null || !Array.isArray(productIds)) {
      return result;
    }
    const now = nowMs();
    const missing: string[] = [];
    for (const id of new Set(productIds)) {
      if (!isValidId(id)) {
        continue;
      }
      const entry = cached(id, now);
      if (entry === undefined) {
        cacheMisses += 1;
        missing.push(id);
      } else {
        cacheHits += 1;
        if (entry.summary !== null) {
          result[id] = entry.summary;
        }
      }
    }
    if (missing.length === 0) {
      return result;
    }
    const batches: string[][] = [];
    for (let i = 0; i < missing.length; i += REVIEWS_BATCH_SIZE) {
      batches.push(missing.slice(i, i + REVIEWS_BATCH_SIZE));
    }
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve("timeout");
      }, timeoutMs);
    });
    // Each batch lands in the result and cache as soon as it succeeds, so a failed or timed-out batch never
    // discards summaries another batch already fetched. The caller gets a snapshot taken at the deadline.
    const settled = Promise.all(
      batches.map(async (ids) => {
        try {
          const found = await fetchBatch(endpoint, ids, controller.signal);
          // A batch that resolves after the deadline (its fetch ignored the abort) is stale: a newer lookup may
          // already have cached fresher summaries for these ids, so it must not touch the result or the cache.
          if (timedOut || controller.signal.aborted) {
            return;
          }
          for (const id of ids) {
            const summary = found.get(id) ?? null;
            remember(id, summary);
            if (summary !== null) {
              result[id] = summary;
            }
          }
        } catch (error) {
          if (!timedOut) {
            recordFailure(error instanceof BatchFailure ? error.reason : "network_error");
          }
        }
      }),
    );
    try {
      // A fetch that ignores its signal still cannot hold the caller past the deadline.
      const outcome = await Promise.race([settled, deadline]);
      if (outcome === "timeout") {
        recordFailure("timeout");
      }
      return { ...result };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  return {
    enabled: disabledReason === undefined,
    getSummaries(productIds) {
      try {
        return lookup(productIds).catch(() => {
          recordFailure("network_error");
          return {};
        });
      } catch {
        recordFailure("network_error");
        return Promise.resolve({});
      }
    },
    stats() {
      return {
        requests,
        cacheHits,
        cacheMisses,
        failures: Object.values(failuresByReason).reduce((sum, count) => sum + count, 0),
        failuresByReason: { ...failuresByReason },
        cacheEntries: cache.size,
        ...(disabledReason === undefined ? {} : { disabledReason }),
      };
    },
  };
}

export interface OfferReviewProof {
  readonly rating: number;
  readonly reviewCount: number;
  readonly verifiedSnippet?: string | undefined;
}

export interface AttachReviewProofOptions {
  readonly minReviewCount?: number | undefined;
  readonly minRating?: number | undefined;
}

/**
 * Returns the offers with `reviewProof` on each one whose product has at least `minReviewCount` reviews (default 1)
 * and an average of at least `minRating` (default 4.0). Other offers are returned unchanged.
 */
export function attachReviewProofToOffers<T extends { readonly productId: string }>(
  offers: readonly T[],
  summaries: ReviewSummaryMap,
  options: AttachReviewProofOptions = {},
): (T & { readonly reviewProof?: OfferReviewProof })[] {
  const minReviewCount = options.minReviewCount ?? 1;
  const minRating = options.minRating ?? 4.0;
  return offers.map((offer) => {
    const summary = Object.hasOwn(summaries, offer.productId)
      ? summaries[offer.productId]
      : undefined;
    if (
      summary === undefined ||
      !(summary.reviewCount >= minReviewCount) ||
      !(summary.averageRating >= minRating)
    ) {
      return offer;
    }
    return {
      ...offer,
      reviewProof: {
        rating: summary.averageRating,
        reviewCount: summary.reviewCount,
        ...(summary.verifiedSnippet === undefined
          ? {}
          : { verifiedSnippet: summary.verifiedSnippet }),
      },
    };
  });
}
