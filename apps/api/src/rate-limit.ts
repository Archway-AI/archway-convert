import { createHash } from "node:crypto";
import { isIP } from "node:net";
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

function property(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  return Reflect.get(value, key);
}

function socketRemoteAddress(env: unknown): string | undefined {
  const address = property(property(property(env, "incoming"), "socket"), "remoteAddress");
  return typeof address === "string" ? address : undefined;
}

export const MAX_TRUSTED_PROXY_HOPS = 10;

export interface StorefrontRateLimitKeyOptions {
  /** Legacy switch: `true` is equivalent to `trustedProxyHops: 1` when `trustedProxyHops` is unset. */
  readonly trustProxy?: boolean;
  /**
   * Number of trusted reverse proxies in front of the app (default 0). The client address is the entry
   * `hops` positions from the right of `X-Forwarded-For`, because each trusted proxy appends the address it
   * received the request from; entries to the left of that are client-controlled and never trusted.
   */
  readonly trustedProxyHops?: number;
}

function proxyHops(options: StorefrontRateLimitKeyOptions): number {
  if (options.trustedProxyHops !== undefined) {
    return Number.isInteger(options.trustedProxyHops) && options.trustedProxyHops > 0
      ? options.trustedProxyHops
      : 0;
  }
  return options.trustProxy === true ? 1 : 0;
}

function ipv6Hextets(address: string): number[] | undefined {
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] | undefined => {
    if (part === "") return [];
    const out: number[] = [];
    for (const group of part.split(":")) {
      if (group.includes(".")) {
        const octets = group.split(".").map(Number);
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        out.push(Number.parseInt(group, 16));
      }
    }
    return out;
  };
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  if (head === undefined || tail === undefined) return undefined;
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return undefined;
  return [...head, ...Array<number>(fill).fill(0), ...tail];
}

/**
 * A canonical rate-limit identity for one address token, or `undefined` for anything that is not an IP literal.
 * IPv4-mapped IPv6 collapses to its IPv4 address, and IPv6 is masked to its /64 so rotating host bits inside one
 * allocation cannot mint fresh buckets.
 */
export function canonicalClientIp(raw: string): string | undefined {
  let value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.includes("%")) return undefined;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return undefined;
  const hextets = ipv6Hextets(value.toLowerCase());
  if (hextets === undefined) return undefined;
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) {
    const [hi, lo] = [hextets[6]!, hextets[7]!];
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${hextets
    .slice(0, 4)
    .map((h) => h.toString(16))
    .join(":")}::/64`;
}

function socketClient(c: Context): string {
  const address = socketRemoteAddress(c.env);
  return (address === undefined ? undefined : canonicalClientIp(address)) ?? "unknown";
}

/**
 * With trusted proxies, the client is the entry `hops` positions from the right of `X-Forwarded-For`. A header
 * that is absent, shorter than `hops`, or carries a non-IP token anywhere in the trusted suffix falls back to the
 * socket peer; `X-Real-IP` is never read.
 */
function clientAddress(c: Context, options: StorefrontRateLimitKeyOptions): string {
  const hops = proxyHops(options);
  if (hops === 0) return socketClient(c);
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded === undefined) return socketClient(c);
  const parts = forwarded
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length < hops) return socketClient(c);
  const trusted = parts.slice(parts.length - hops).map(canonicalClientIp);
  if (trusted.some((ip) => ip === undefined)) return socketClient(c);
  return trusted[0]!;
}

/**
 * Pre-auth key: `c:<client hash>`. Strictly IP-derived. It never reads the unauthenticated `x-tenant-id` /
 * `x-archway-tenant-id` headers, so an anonymous caller cannot name a victim's bucket or mint new keys by
 * rotating header values.
 */
export function clientRateLimitKey(
  c: Context,
  options: StorefrontRateLimitKeyOptions = {},
): string {
  return `c:${hashRateLimitPart(clientAddress(c, options))}`;
}

/** Post-auth key: `t:<tenant hash>:c:<client hash>`. Only call with a tenant id an authenticator has verified. */
export function verifiedTenantRateLimitKey(
  c: Context,
  tenantId: string,
  options: StorefrontRateLimitKeyOptions = {},
): string {
  return `t:${hashRateLimitPart(tenantId.trim().toLowerCase())}:c:${hashRateLimitPart(clientAddress(c, options))}`;
}

/**
 * @deprecated Derives the tenant part from unauthenticated request headers, which callers can spoof. Use
 * {@link clientRateLimitKey} before authentication and {@link verifiedTenantRateLimitKey} after it. Retained
 * for backwards compatibility; `createApp` no longer uses it.
 */
export function storefrontRateLimitKey(
  c: Context,
  options: StorefrontRateLimitKeyOptions = {},
): string {
  const tenant = (c.req.header("x-archway-tenant-id") ?? c.req.header("x-tenant-id") ?? "")
    .trim()
    .toLowerCase();
  return `t:${hashRateLimitPart(tenant)}:c:${hashRateLimitPart(clientAddress(c, options))}`;
}

export function createStorefrontRateLimitKey(
  options: StorefrontRateLimitKeyOptions = {},
): (c: Context) => string {
  return (c) => storefrontRateLimitKey(c, options);
}

/** Pre-auth per-client buckets are this many times the per-verified-tenant budget, so shared NATs are not starved. */
export const PRE_AUTH_BURST_MULTIPLIER = 10;

export const STOREFRONT_OFFERS_LIMIT: TokenBucketConfig = { capacity: 60, refillPerSecond: 30 };
export const STOREFRONT_PROMOS_LIMIT: TokenBucketConfig = { capacity: 120, refillPerSecond: 60 };
export const STOREFRONT_LEADS_LIMIT: TokenBucketConfig = { capacity: 10, refillPerSecond: 1 / 6 };
export const STOREFRONT_SURVEYS_LIMIT: TokenBucketConfig = { capacity: 30, refillPerSecond: 3 };
export const STOREFRONT_QUIZZES_LIMIT: TokenBucketConfig = { capacity: 30, refillPerSecond: 3 };

/** Per-IP pre-auth buckets for the routes outside the storefront set, and per-principal buckets for admin routes. */
export interface RouteRateLimits {
  /** `GET /ready`: generous so orchestrator probes never trip while a probe flood is shed. */
  readonly ready?: TokenBucketConfig | undefined;
  /** `POST /v1/checkout-blocks/render` and `/event`, per client IP. */
  readonly checkoutBlocks?: TokenBucketConfig | undefined;
  /** `POST /v1/checkout-blocks/commerce-render` and `/blocks/:blockKey`, per client IP (Commerce servers). */
  readonly commerceRender?: TokenBucketConfig | undefined;
  /** `POST /v1/post-purchase/offer` and `/sign-changeset`, per client IP. */
  readonly postPurchase?: TokenBucketConfig | undefined;
  /** `/oauth/*` and `/v1/host/oauth/*`, per client IP. */
  readonly oauth?: TokenBucketConfig | undefined;
  /** `/v1/webhooks/*`, per client IP. */
  readonly webhooks?: TokenBucketConfig | undefined;
  /** `POST /v1/host/shopify/shell/*` (the flagship Shopify App's signed lifecycle calls), per client IP. */
  readonly shopifyShell?: TokenBucketConfig | undefined;
  /** Admin, MCP, debug, analytics, experiment and metrics routes: per client IP before auth. */
  readonly adminPreAuth?: TokenBucketConfig | undefined;
  /** The same admin routes per authenticated principal. */
  readonly adminPrincipal?: TokenBucketConfig | undefined;
  /** `POST /v1/debug/trace-offer` per authenticated principal: it can hydrate live host catalogs. */
  readonly debugTrace?: TokenBucketConfig | undefined;
}

export const DEFAULT_ROUTE_RATE_LIMITS: Required<{
  readonly [K in keyof RouteRateLimits]: TokenBucketConfig;
}> = {
  ready: { capacity: 120, refillPerSecond: 2 },
  checkoutBlocks: { capacity: 1_200, refillPerSecond: 600 },
  commerceRender: { capacity: 6_000, refillPerSecond: 3_000 },
  postPurchase: { capacity: 600, refillPerSecond: 100 },
  oauth: { capacity: 60, refillPerSecond: 1 },
  webhooks: { capacity: 3_000, refillPerSecond: 1_000 },
  shopifyShell: { capacity: 600, refillPerSecond: 50 },
  adminPreAuth: { capacity: 1_200, refillPerSecond: 200 },
  adminPrincipal: { capacity: 600, refillPerSecond: 100 },
  debugTrace: { capacity: 30, refillPerSecond: 0.5 },
};

/** Post-auth admin key: `p:<principal hash>`. Only call with an actor an authenticator has verified. */
export function principalRateLimitKey(actor: string): string {
  return `p:${hashRateLimitPart(actor)}`;
}
