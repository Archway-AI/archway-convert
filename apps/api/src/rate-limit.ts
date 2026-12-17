import { createHash } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";

export interface TokenBucketConfig {
  /** Burst size in tokens. Integer >= 1. */
  readonly capacity: number;
  /** Steady refill rate. Finite and > 0. */
  readonly refillPerSecond: number;
  /** Hard cap on live buckets (default 10_000). The oldest bucket is evicted first. */
  readonly maxBuckets?: number;
  /** Injectable clock in epoch milliseconds, for deterministic tests. */
  readonly nowMs?: () => number;
}

export type RateLimitDecision =
  | {
      readonly allowed: true;
      readonly remaining: number;
      readonly limit: number;
      readonly resetSeconds: number;
    }
  | {
      readonly allowed: false;
      readonly remaining: 0;
      readonly limit: number;
      readonly retryAfterSeconds: number;
      readonly resetSeconds: number;
    };

export const DEFAULT_MAX_BUCKETS = 10_000;

interface Bucket {
  tokens: number;
  updatedMs: number;
}

/**
 * In-memory token bucket keyed by an opaque string. Memory is strictly bounded: a `Map` keeps insertion
 * order, every touch re-inserts the key at the tail, and a new key past `maxBuckets` evicts the head.
 * Key spraying therefore costs an attacker their own bucket history, never the process its memory.
 */
export class TokenBucketLimiter {
  readonly #capacity: number;
  readonly #refillPerMs: number;
  readonly #refillPerSecond: number;
  readonly #maxBuckets: number;
  readonly #nowMs: () => number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(config: TokenBucketConfig) {
    const maxBuckets = config.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    if (!Number.isInteger(config.capacity) || config.capacity < 1) {
      throw new RangeError("capacity must be an integer >= 1");
    }
    if (!Number.isFinite(config.refillPerSecond) || config.refillPerSecond <= 0) {
      throw new RangeError("refillPerSecond must be a finite number > 0");
    }
    if (!Number.isInteger(maxBuckets) || maxBuckets < 1) {
      throw new RangeError("maxBuckets must be an integer >= 1");
    }
    this.#capacity = config.capacity;
    this.#refillPerSecond = config.refillPerSecond;
    this.#refillPerMs = config.refillPerSecond / 1000;
    this.#maxBuckets = maxBuckets;
    this.#nowMs = config.nowMs ?? Date.now;
  }

  consume(key: string, cost = 1): RateLimitDecision {
    if (!Number.isFinite(cost) || cost <= 0)
      throw new RangeError("cost must be a finite number > 0");
    const now = this.#nowMs();
    const existing = this.#buckets.get(key);
    let bucket: Bucket;
    if (existing) {
      // A clock that steps backwards refills nothing and never rewinds the high-water mark.
      if (now > existing.updatedMs) {
        const elapsed = now - existing.updatedMs;
        existing.tokens = Math.min(this.#capacity, existing.tokens + elapsed * this.#refillPerMs);
        existing.updatedMs = now;
      }
      bucket = existing;
      this.#buckets.delete(key);
    } else {
      bucket = { tokens: this.#capacity, updatedMs: now };
      while (this.#buckets.size >= this.#maxBuckets) {
        const oldest = this.#buckets.keys().next();
        if (oldest.done) break;
        this.#buckets.delete(oldest.value);
      }
    }
    this.#buckets.set(key, bucket);

    if (cost <= bucket.tokens) {
      bucket.tokens -= cost;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        limit: this.#capacity,
        resetSeconds: this.#secondsToFull(bucket.tokens),
      };
    }
    // A cost above capacity can never succeed; report the time to a full bucket instead of a lie.
    const needed = Math.min(cost, this.#capacity) - bucket.tokens;
    return {
      allowed: false,
      remaining: 0,
      limit: this.#capacity,
      retryAfterSeconds: Math.max(1, Math.ceil(needed / this.#refillPerSecond)),
      resetSeconds: this.#secondsToFull(bucket.tokens),
    };
  }

  size(): number {
    return this.#buckets.size;
  }

  clear(): void {
    this.#buckets.clear();
  }

  #secondsToFull(tokens: number): number {
    return Math.max(0, Math.ceil((this.#capacity - tokens) / this.#refillPerSecond));
  }
}

export interface RateLimitMiddlewareOptions {
  readonly limiter: TokenBucketLimiter;
  readonly keyExtractor: (c: Context) => string;
  /** Called on every rejection with the (already hashed) key. Never receives raw IPs or tokens. */
  readonly onLimited?: (key: string, decision: RateLimitDecision) => void;
  /** Called once per request with the (already hashed) key, for both allowed and limited decisions. */
  readonly onDecision?: (key: string, decision: RateLimitDecision) => void;
}

/** Telemetry callbacks must never disrupt request handling. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Intentionally ignored: observability failures cannot affect the response.
  }
}

export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions): MiddlewareHandler {
  return async (c, next) => {
    const key = options.keyExtractor(c);
    const decision = options.limiter.consume(key);
    safely(() => options.onDecision?.(key, decision));
    c.header("X-RateLimit-Limit", String(decision.limit));
    c.header("X-RateLimit-Remaining", String(decision.remaining));
    c.header("X-RateLimit-Reset", String(decision.resetSeconds));
    if (decision.allowed) {
      await next();
      return;
    }
    safely(() => options.onLimited?.(key, decision));
    c.header("Retry-After", String(decision.retryAfterSeconds));
    c.header("Cache-Control", "private, no-store");
    return c.json({ error: "rate_limited" }, 429);
  };
}

const MAX_HASH_INPUT_CHARS = 256;

/** SHA-256 truncated to 16 hex chars. Raw identifiers never reach the limiter's map, logs, or metrics. */
export function hashRateLimitPart(value: string): string {
  return createHash("sha256")
    .update(value.slice(0, MAX_HASH_INPUT_CHARS))
    .digest("hex")
    .slice(0, 16);
}

function clientAddress(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
    const real = c.req.header("x-real-ip")?.trim();
    if (real) return real;
  }
  const env: unknown = c.env;
  if (typeof env === "object" && env !== null && "incoming" in env) {
    const incoming = env.incoming;
    if (typeof incoming === "object" && incoming !== null && "socket" in incoming) {
      const socket = incoming.socket;
      if (typeof socket === "object" && socket !== null && "remoteAddress" in socket) {
        if (typeof socket.remoteAddress === "string") return socket.remoteAddress;
      }
    }
  }
  return "unknown";
}

export interface StorefrontRateLimitKeyOptions {
  /** Only honor X-Forwarded-For / X-Real-IP when running behind a trusted reverse proxy. Defaults to false. */
  readonly trustProxy?: boolean;
}

/**
 * Default storefront key: `t:<tenant hash>:c:<client hash>`. Ignores spoofable forwarded headers
 * unless `trustProxy: true` is explicitly configured for deployments behind a trusted edge proxy.
 */
export function storefrontRateLimitKey(
  c: Context,
  options: StorefrontRateLimitKeyOptions = {},
): string {
  const tenant = (c.req.header("x-archway-tenant-id") ?? c.req.header("x-tenant-id") ?? "")
    .trim()
    .toLowerCase();
  const client = clientAddress(c, options.trustProxy === true)
    .trim()
    .toLowerCase();
  return `t:${hashRateLimitPart(tenant)}:c:${hashRateLimitPart(client)}`;
}

export function createStorefrontRateLimitKey(
  options: StorefrontRateLimitKeyOptions = {},
): (c: Context) => string {
  return (c) => storefrontRateLimitKey(c, options);
}

export const STOREFRONT_OFFERS_LIMIT: TokenBucketConfig = { capacity: 60, refillPerSecond: 30 };
export const STOREFRONT_PROMOS_LIMIT: TokenBucketConfig = { capacity: 120, refillPerSecond: 60 };
/** Lead relay is the costliest public write: 10 burst, one more every six seconds. */
export const STOREFRONT_LEADS_LIMIT: TokenBucketConfig = { capacity: 10, refillPerSecond: 1 / 6 };
export const STOREFRONT_SURVEYS_LIMIT: TokenBucketConfig = { capacity: 30, refillPerSecond: 3 };
