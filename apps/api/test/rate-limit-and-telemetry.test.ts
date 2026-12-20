import { Hono } from "hono";
import { routePath } from "hono/route";
import { describe, expect, it } from "vitest";
import {
  canonicalClientIp,
  clientRateLimitKey,
  createRateLimitMiddleware,
  createStorefrontRateLimitKey,
  verifiedTenantRateLimitKey,
  hashRateLimitPart,
  storefrontRateLimitKey,
  STOREFRONT_LEADS_LIMIT,
  STOREFRONT_OFFERS_LIMIT,
  STOREFRONT_PROMOS_LIMIT,
  STOREFRONT_SURVEYS_LIMIT,
  TokenBucketLimiter,
  type RateLimitDecision,
} from "../src/rate-limit.ts";
import {
  ConvertTelemetry,
  createTelemetryMiddleware,
  sanitizeRouteLabel,
} from "../src/telemetry.ts";

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("TokenBucketLimiter", () => {
  it("allows a burst up to capacity, then rejects with a retry hint", () => {
    const t = clock();
    const limiter = new TokenBucketLimiter({ capacity: 3, refillPerSecond: 1, nowMs: t.now });
    const decisions = [1, 2, 3, 4].map(() => limiter.consume("k"));
    expect(decisions.map((d) => d.allowed)).toEqual([true, true, true, false]);
    expect(decisions.slice(0, 3).map((d) => d.remaining)).toEqual([2, 1, 0]);
    const denied = decisions[3] as Extract<RateLimitDecision, { allowed: false }>;
    expect(denied.remaining).toBe(0);
    expect(denied.limit).toBe(3);
    expect(denied.retryAfterSeconds).toBe(1);
  });

  it("refills deterministically and never beyond capacity", () => {
    const t = clock();
    const limiter = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 2, nowMs: t.now });
    limiter.consume("k");
    limiter.consume("k");
    expect(limiter.consume("k").allowed).toBe(false);
    t.advance(499);
    expect(limiter.consume("k").allowed).toBe(false);
    t.advance(1);
    expect(limiter.consume("k").allowed).toBe(true);
    t.advance(60_000);
    const full = limiter.consume("k");
    expect(full).toMatchObject({ allowed: true, remaining: 1 });
    // A clock stepping backwards must not mint tokens, throw, or rewind the high-water mark.
    t.advance(-120_000);
    expect(limiter.consume("k").allowed).toBe(true);
    expect(limiter.consume("k").allowed).toBe(false);
    // Recovering back to the previous timestamp must not refill tokens a second time.
    t.advance(120_000);
    expect(limiter.consume("k").allowed).toBe(false);
    // Only advancing strictly past the high-water mark refills again.
    t.advance(500);
    expect(limiter.consume("k").allowed).toBe(true);
  });

  it("isolates keys and honours cost", () => {
    const t = clock();
    const limiter = new TokenBucketLimiter({ capacity: 5, refillPerSecond: 1, nowMs: t.now });
    expect(limiter.consume("a", 5).allowed).toBe(true);
    expect(limiter.consume("a").allowed).toBe(false);
    expect(limiter.consume("b").allowed).toBe(true);
    expect(limiter.consume("c", 6).allowed).toBe(false);
  });

  it("bounds memory by evicting the oldest bucket", () => {
    const t = clock();
    const limiter = new TokenBucketLimiter({
      capacity: 1,
      refillPerSecond: 0.001,
      maxBuckets: 3,
      nowMs: t.now,
    });
    for (let i = 0; i < 50; i++) limiter.consume(`spray-${i}`);
    expect(limiter.size()).toBe(3);
    // Touching a key keeps it young: spray-47 survives one more insert, spray-48 is evicted.
    limiter.consume("spray-47");
    limiter.consume("fresh");
    expect(limiter.size()).toBe(3);
    expect(limiter.consume("spray-47").allowed).toBe(false);
    expect(limiter.consume("spray-48").allowed).toBe(true);
    limiter.clear();
    expect(limiter.size()).toBe(0);
  });

  it("rejects invalid configuration", () => {
    expect(() => new TokenBucketLimiter({ capacity: 0, refillPerSecond: 1 })).toThrow(RangeError);
    expect(() => new TokenBucketLimiter({ capacity: 1.5, refillPerSecond: 1 })).toThrow(RangeError);
    expect(() => new TokenBucketLimiter({ capacity: 1, refillPerSecond: 0 })).toThrow(RangeError);
    expect(() => new TokenBucketLimiter({ capacity: 1, refillPerSecond: Infinity })).toThrow(
      RangeError,
    );
    expect(
      () => new TokenBucketLimiter({ capacity: 1, refillPerSecond: 1, maxBuckets: 0 }),
    ).toThrow(RangeError);
  });

  it("ships valid presets", () => {
    for (const preset of [
      STOREFRONT_OFFERS_LIMIT,
      STOREFRONT_PROMOS_LIMIT,
      STOREFRONT_LEADS_LIMIT,
      STOREFRONT_SURVEYS_LIMIT,
    ]) {
      expect(() => new TokenBucketLimiter(preset)).not.toThrow();
    }
    expect(STOREFRONT_LEADS_LIMIT.capacity).toBeLessThan(STOREFRONT_PROMOS_LIMIT.capacity);
  });
});

function build(limited: string[] = [], trustProxy = true) {
  const t = clock();
  const limiter = new TokenBucketLimiter({
    capacity: 2,
    refillPerSecond: 0.5,
    maxBuckets: 100,
    nowMs: t.now,
  });
  const app = new Hono();
  app.use(
    "/v1/promos",
    createRateLimitMiddleware({
      limiter,
      keyExtractor: createStorefrontRateLimitKey({ trustProxy }),
      onLimited: (key) => limited.push(key),
    }),
  );
  app.post("/v1/promos", (c) => c.json({ ok: true }));
  return { app, limiter, t };
}
const call = (app: Hono, headers: Record<string, string>) =>
  app.request("/v1/promos", { method: "POST", headers });

describe("rate limit middleware", () => {
  it("sets headers on success and returns 429 with Retry-After once drained", async () => {
    const { app } = build();
    const headers = { "x-forwarded-for": "203.0.113.9", "x-archway-tenant-id": "tenant-a" };
    const first = await call(app, headers);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-ratelimit-limit")).toBe("2");
    expect(first.headers.get("x-ratelimit-remaining")).toBe("1");
    expect(first.headers.get("x-ratelimit-reset")).toBe("2");
    await call(app, headers);
    const limited = await call(app, headers);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(limited.headers.get("retry-after")).toBe("2");
    expect(limited.headers.get("cache-control")).toBe("private, no-store");
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
  });

  it("limits per client and tenant, and recovers after the refill window", async () => {
    const { app, t } = build();
    const a = { "x-forwarded-for": "203.0.113.9", "x-archway-tenant-id": "tenant-a" };
    const b = { "x-forwarded-for": "198.51.100.4", "x-archway-tenant-id": "tenant-a" };
    await call(app, a);
    await call(app, a);
    expect((await call(app, a)).status).toBe(429);
    expect((await call(app, b)).status).toBe(200);
    t.advance(2_000);
    expect((await call(app, a)).status).toBe(200);
  });

  it("keeps raw IPs and tenant ids out of keys, callbacks and memory", async () => {
    const limitedKeys: string[] = [];
    const { app, limiter } = build(limitedKeys);
    const headers = { "x-forwarded-for": "203.0.113.77, 10.0.0.1", "x-tenant-id": "tenant-secret" };
    for (let i = 0; i < 3; i++) await call(app, headers);
    expect(limitedKeys).toHaveLength(1);
    const [key] = limitedKeys;
    expect(key).toMatch(/^t:[0-9a-f]{16}:c:[0-9a-f]{16}$/);
    expect(key).not.toContain("10.0.0.1");
    expect(key).not.toContain("tenant-secret");
    expect(key).toBe(`t:${hashRateLimitPart("tenant-secret")}:c:${hashRateLimitPart("10.0.0.1")}`);
    expect(limiter.size()).toBe(1);
  });

  it("keeps spraying clients inside the bucket cap", async () => {
    const t = clock();
    const limiter = new TokenBucketLimiter({
      capacity: 1,
      refillPerSecond: 1,
      maxBuckets: 25,
      nowMs: t.now,
    });
    const app = new Hono();
    app.use(
      "*",
      createRateLimitMiddleware({
        limiter,
        keyExtractor: createStorefrontRateLimitKey({ trustProxy: true }),
      }),
    );
    app.get("/", (c) => c.text("ok"));
    for (let i = 0; i < 200; i++) {
      await app.request("/", { headers: { "x-forwarded-for": `10.1.${i >> 8}.${i & 255}` } });
    }
    expect(limiter.size()).toBe(25);
  });

  it("ignores spoofed X-Forwarded-For headers by default when trustProxy is false", async () => {
    const { app, limiter } = build([], false);
    await call(app, { "x-forwarded-for": "203.0.113.1", "x-archway-tenant-id": "tenant-a" });
    await call(app, { "x-forwarded-for": "203.0.113.2", "x-archway-tenant-id": "tenant-a" });
    const third = await call(app, {
      "x-forwarded-for": "203.0.113.3",
      "x-archway-tenant-id": "tenant-a",
    });
    expect(third.status).toBe(429);
    expect(limiter.size()).toBe(1);
    expect(storefrontRateLimitKey({ req: { header: () => undefined }, env: {} } as never)).toMatch(
      /^t:[0-9a-f]{16}:c:[0-9a-f]{16}$/,
    );
  });

  it("canonicalizes tenant UUID casing and client IP casing so varying case cannot bypass limits", async () => {
    const { app, limiter } = build([], true);
    const first = await call(app, {
      "x-forwarded-for": "2001:DB8::1",
      "x-archway-tenant-id": "550E8400-E29B-41D4-A716-446655440000",
    });
    const second = await call(app, {
      "x-forwarded-for": "2001:db8::1",
      "x-archway-tenant-id": "550e8400-e29b-41d4-a716-446655440000",
    });
    const third = await call(app, {
      "x-forwarded-for": " 2001:Db8::1 ",
      "x-archway-tenant-id": " 550e8400-E29B-41d4-a716-446655440000 ",
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(limiter.size()).toBe(1);
  });
});

describe("trusted proxy hops and key builders", () => {
  const xff = { "x-forwarded-for": "1.2.3.4, 198.51.100.7" };

  it("selects the rightmost untrusted entry with trustedProxyHops: 1, ignoring the spoofed leftmost", async () => {
    const app = new Hono();
    let key = "";
    app.get("/", (c) => {
      key = clientRateLimitKey(c, { trustedProxyHops: 1 });
      return c.text("ok");
    });
    await app.request("/", { headers: xff });
    expect(key).toBe(`c:${hashRateLimitPart("198.51.100.7")}`);
    expect(key).not.toBe(`c:${hashRateLimitPart("1.2.3.4")}`);
  });

  it("walks hops from the right and fails closed to the socket when the header is too short", async () => {
    const results: Record<string, string> = {};
    const app = new Hono();
    app.get("/", (c) => {
      results["2"] = clientRateLimitKey(c, { trustedProxyHops: 2 });
      results["5"] = clientRateLimitKey(c, { trustedProxyHops: 5 });
      results["0"] = clientRateLimitKey(c, { trustedProxyHops: 0, trustProxy: true });
      results["legacy"] = clientRateLimitKey(c, { trustProxy: true });
      results["off"] = clientRateLimitKey(c);
      return c.text("ok");
    });
    await app.request("/", {
      headers: { "x-forwarded-for": "9.9.9.9, 1.2.3.4, , 198.51.100.7", "x-real-ip": "7.7.7.7" },
    });
    expect(results["2"]).toBe(`c:${hashRateLimitPart("1.2.3.4")}`);
    expect(results["5"]).toBe(`c:${hashRateLimitPart("unknown")}`);
    expect(results["legacy"]).toBe(`c:${hashRateLimitPart("198.51.100.7")}`);
    expect(results["0"]).toBe(results["off"]);
    expect(results["off"]).toBe(`c:${hashRateLimitPart("unknown")}`);
  });

  it("never reads x-real-ip, with or without x-forwarded-for", async () => {
    const results: string[] = [];
    const app = new Hono();
    app.get("/", (c) => {
      results.push(clientRateLimitKey(c, { trustedProxyHops: 1 }));
      return c.text("ok");
    });
    await app.request("/", { headers: { "x-real-ip": "7.7.7.7" } });
    await app.request("/", { headers: { "x-real-ip": "7.7.7.7", "x-forwarded-for": "5.5.5.5" } });
    expect(results[0]).toBe(`c:${hashRateLimitPart("unknown")}`);
    expect(results[1]).toBe(`c:${hashRateLimitPart("5.5.5.5")}`);
  });

  it("refuses non-IP tokens in the trusted suffix and uses the socket peer instead", async () => {
    const results: string[] = [];
    const app = new Hono();
    app.get("/", (c) => {
      results.push(clientRateLimitKey(c, { trustedProxyHops: 2 }));
      return c.text("ok");
    });
    for (const xff of [
      "attacker-chosen-bucket, 10.0.0.1",
      "1.2.3.4, not-an-ip",
      "1.2.3.4:8080, 10.0.0.1",
      "fe80::1%eth0, 10.0.0.1",
      "1.2.3.400, 10.0.0.1",
    ]) {
      await app.request("/", { headers: { "x-forwarded-for": xff } });
    }
    for (const key of results) expect(key).toBe(`c:${hashRateLimitPart("unknown")}`);
  });

  it("collapses IPv4-mapped IPv6 to IPv4 and masks IPv6 to its /64", () => {
    expect(canonicalClientIp("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(canonicalClientIp("::FFFF:cb00:7109")).toBe("203.0.113.9");
    expect(canonicalClientIp("[2001:db8:abcd:1234::1]")).toBe("2001:db8:abcd:1234::/64");
    expect(canonicalClientIp("2001:0DB8:ABCD:1234:ffff:ffff:ffff:fffe")).toBe(
      "2001:db8:abcd:1234::/64",
    );
    expect(canonicalClientIp("::1")).toBe("0:0:0:0::/64");
    expect(canonicalClientIp("64:ff9b::192.0.2.33")).toBe("64:ff9b:0:0::/64");
    expect(canonicalClientIp("198.51.100.7")).toBe("198.51.100.7");
    for (const bad of ["", "unknown", "1.2.3", "::ffff:1.2.3.256", "2001:db8::g", "fe80::1%en0"]) {
      expect(canonicalClientIp(bad)).toBeUndefined();
    }
  });

  it("canonicalizes the socket peer the same way when no proxy is trusted", async () => {
    const keys: string[] = [];
    const app = new Hono();
    app.get("/", (c) => {
      keys.push(clientRateLimitKey(c), clientRateLimitKey(c, { trustedProxyHops: 1 }));
      return c.text("ok");
    });
    const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
    await app.request("/", {}, socket("::ffff:203.0.113.9"));
    await app.request("/", { headers: { "x-forwarded-for": "garbage" } }, socket("203.0.113.9"));
    await app.request("/", {}, socket("2001:db8:abcd:1234::99"));
    expect(keys.slice(0, 4)).toEqual(Array(4).fill(`c:${hashRateLimitPart("203.0.113.9")}`));
    expect(keys[4]).toBe(`c:${hashRateLimitPart("2001:db8:abcd:1234::/64")}`);
  });

  it("puts every /128 rotated inside one /64 into a single bucket", async () => {
    const { app, limiter } = build([], true);
    const statuses: number[] = [];
    for (const address of [
      "2001:db8:abcd:1234::1",
      "2001:db8:abcd:1234::2",
      "2001:db8:abcd:1234:dead:beef:0:1",
      "2001:DB8:ABCD:1234:ffff:ffff:ffff:ffff",
    ]) {
      const res = await call(app, { "x-forwarded-for": address });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 200, 429, 429]);
    expect(limiter.size()).toBe(1);
  });

  it("never reads unauthenticated tenant headers in the pre-auth key", async () => {
    const keys: string[] = [];
    const app = new Hono();
    app.get("/", (c) => {
      keys.push(clientRateLimitKey(c), verifiedTenantRateLimitKey(c, " Tenant-A "));
      return c.text("ok");
    });
    await app.request("/", { headers: { "x-tenant-id": "victim-1" } });
    await app.request("/", { headers: { "x-archway-tenant-id": "victim-2" } });
    expect(keys[0]).toBe(keys[2]);
    expect(keys[0]).toMatch(/^c:[0-9a-f]{16}$/);
    expect(keys[1]).toBe(`t:${hashRateLimitPart("tenant-a")}:c:${hashRateLimitPart("unknown")}`);
    expect(keys[1]).toBe(keys[3]);
  });
});

describe("ConvertTelemetry", () => {
  it("computes nearest-rank p50/p95/p99 per route", () => {
    const telemetry = new ConvertTelemetry();
    for (let ms = 1; ms <= 100; ms++) {
      telemetry.recordHttpRequest({
        route: "/v1/promos",
        method: "POST",
        status: ms === 100 ? 503 : 200,
        durationMs: ms,
      });
    }
    const [route] = telemetry.snapshot().routes;
    expect(route).toMatchObject({
      route: "POST /v1/promos",
      count: 100,
      errorCount: 1,
      p50Ms: 50,
      p95Ms: 95,
      p99Ms: 99,
      statusClasses: { "2xx": 99, "5xx": 1 },
    });
  });

  it("keeps a bounded sliding reservoir under more than 2000 samples", () => {
    const telemetry = new ConvertTelemetry({ reservoirSize: 1024 });
    for (let i = 0; i < 1500; i++) {
      telemetry.recordHttpRequest({
        route: "/v1/offers",
        method: "POST",
        status: 200,
        durationMs: 500,
      });
    }
    for (let i = 0; i < 2500; i++) {
      telemetry.recordHttpRequest({
        route: "/v1/offers",
        method: "POST",
        status: 200,
        durationMs: 2,
      });
    }
    const [route] = telemetry.snapshot().routes;
    // Lifetime counters keep counting while percentiles only reflect the latest 1024 samples.
    expect(route?.count).toBe(4000);
    expect(route?.p99Ms).toBe(2);
    expect(route?.p50Ms).toBe(2);
    expect(route?.sumMs).toBe(1500 * 500 + 2500 * 2);
  });

  it("bounds route, method, reason and cache label cardinality", () => {
    const telemetry = new ConvertTelemetry({ maxRoutes: 4 });
    for (let i = 0; i < 100; i++) {
      telemetry.recordHttpRequest({
        route: `/v1/r${i}`,
        method: "GET",
        status: 200,
        durationMs: 1,
      });
      telemetry.recordFailOpen({ component: "host_port", reason: `reason_${i}` });
      telemetry.recordCacheEvent({ cache: `cache_${i}`, hit: i % 2 === 0 });
    }
    telemetry.recordHttpRequest({
      route: "/v1/orders/user@example.com?token=abc",
      method: "TRACE",
      status: 200,
      durationMs: 1,
    });
    const snap = telemetry.snapshot();
    expect(snap.routes.length).toBeLessThanOrEqual(6);
    expect(snap.failOpenCounters.length).toBeLessThanOrEqual(17);
    expect(snap.cacheStats.length).toBeLessThanOrEqual(33);
    expect(snap.routes.map((r) => r.route)).toContain("OTHER other");
  });

  it("collapses id-like path segments and rejects unsafe labels", () => {
    expect(sanitizeRouteLabel("/v1/orders/12345/lines")).toBe("/v1/orders/:id/lines");
    expect(sanitizeRouteLabel("/v1/t/3f2b6c1e-7a44-4d0e-9f3b-5a1d2c3e4f50")).toBe("/v1/t/:id");
    expect(sanitizeRouteLabel("/v1/x?email=a@b.co")).toBe("other");
    expect(sanitizeRouteLabel("")).toBe("other");
    expect(sanitizeRouteLabel(`/${"a".repeat(200)}`)).toBe("other");
    expect(sanitizeRouteLabel("/v1/surveys/*")).toBe("/v1/surveys/*");
  });

  it("counts fail-open, cache and rate-limit events", () => {
    const telemetry = new ConvertTelemetry();
    telemetry.recordFailOpen({ component: "checkout_render", reason: "timeout" });
    telemetry.recordFailOpen({ component: "checkout_render", reason: "timeout" });
    telemetry.recordFailOpen({ component: "wasm_kernel", reason: "Bad Reason With Spaces" });
    telemetry.recordCacheEvent({ cache: "catalog", hit: true });
    telemetry.recordCacheEvent({ cache: "catalog", hit: false });
    telemetry.recordCacheEvent({ cache: "catalog", hit: false });
    telemetry.recordRateLimit({ route: "/v1/promos/leads", allowed: true });
    telemetry.recordRateLimit({ route: "/v1/promos/leads", allowed: false });
    const snap = telemetry.snapshot();
    expect(snap.failOpenCounters).toEqual([
      { component: "checkout_render", reason: "timeout", count: 2 },
      { component: "wasm_kernel", reason: "other", count: 1 },
    ]);
    expect(snap.cacheStats).toEqual([{ cache: "catalog", hits: 1, misses: 2 }]);
    expect(snap.rateLimitStats).toEqual([{ route: "/v1/promos/leads", allowed: 1, limited: 1 }]);
  });

  it("renders valid Prometheus text exposition", () => {
    const telemetry = new ConvertTelemetry();
    telemetry.recordHttpRequest({
      route: "/v1/offers",
      method: "POST",
      status: 200,
      durationMs: 4,
    });
    telemetry.recordHttpRequest({
      route: "/v1/offers",
      method: "POST",
      status: 500,
      durationMs: 9,
    });
    telemetry.recordFailOpen({ component: "lead_sink", reason: "timeout" });
    telemetry.recordCacheEvent({ cache: "catalog", hit: true });
    telemetry.recordRateLimit({ route: "/v1/offers", allowed: false });
    const text = telemetry.toPrometheusText();
    expect(text.endsWith("\n")).toBe(true);
    for (const name of [
      "convert_http_requests_total",
      "convert_http_request_duration_ms",
      "convert_fail_open_total",
      "convert_cache_lookups_total",
      "convert_rate_limit_total",
    ]) {
      expect(text).toContain(`# HELP ${name} `);
      expect(text).toContain(`# TYPE ${name} `);
    }
    expect(text).toContain(
      'convert_http_requests_total{route="/v1/offers",method="POST",status_class="5xx"} 1',
    );
    expect(text).toContain(
      'convert_http_request_duration_ms{route="/v1/offers",method="POST",quantile="0.99"} 9',
    );
    expect(text).toContain(
      'convert_http_request_duration_ms_count{route="/v1/offers",method="POST"} 2',
    );
    const sample =
      /^[a-z_][a-z0-9_]*(\{[a-z_]+="[^"\\\n]*"(,[a-z_]+="[^"\\\n]*")*\})? -?\d+(\.\d+)?$/;
    for (const line of text.trimEnd().split("\n")) {
      if (!line.startsWith("#")) expect(line, line).toMatch(sample);
    }
  });
});

describe("telemetry middleware", () => {
  it("times requests by route template and logs no PII, headers or bodies", async () => {
    const telemetry = new ConvertTelemetry();
    const lines: string[] = [];
    let tick = 0;
    const app = new Hono();
    app.use(
      "*",
      createTelemetryMiddleware(telemetry, (c) => routePath(c, -1), {
        onLog: (line) => lines.push(line),
        now: () => (tick += 5),
      }),
    );
    app.post("/v1/orders/:orderId", (c) => c.json({ ok: true }));
    app.get("/boom", () => {
      throw new Error("kaboom user@example.com");
    });
    app.onError((_e, c) => c.json({ error: "internal_error" }, 500));

    const ok = await app.request("/v1/orders/987654321", {
      method: "POST",
      headers: {
        authorization: "Bearer storefront:secret-token",
        cookie: "session=abc123",
        "x-forwarded-for": "203.0.113.9",
      },
      body: JSON.stringify({ email: "shopper@example.com" }),
    });
    expect(ok.status).toBe(200);
    await app.request("/boom");

    const snap = telemetry.snapshot();
    expect(snap.routes.map((r) => [r.route, r.count, r.errorCount])).toEqual([
      ["GET /boom", 1, 1],
      ["POST /v1/orders/:orderId", 1, 0],
    ]);
    expect(snap.routes[1]).toMatchObject({ p50Ms: 5, sumMs: 5 });

    expect(lines).toHaveLength(2);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(Object.keys(parsed[0] ?? {}).toSorted()).toEqual([
      "durationMs",
      "event",
      "method",
      "route",
      "status",
    ]);
    const everything = lines.join("\n") + telemetry.toPrometheusText();
    for (const secret of [
      "987654321",
      "secret-token",
      "abc123",
      "203.0.113.9",
      "shopper@example.com",
      "user@example.com",
      "kaboom",
    ]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("emits nothing when no log sink is supplied", async () => {
    const telemetry = new ConvertTelemetry();
    const app = new Hono();
    app.use(
      "*",
      createTelemetryMiddleware(telemetry, () => "/health"),
    );
    app.get("/health", (c) => c.text("ok"));
    expect((await app.request("/health")).status).toBe(200);
    expect(telemetry.snapshot().routes[0]?.count).toBe(1);
  });

  it("swallows synchronous onLog failures without altering the request outcome", async () => {
    const telemetry = new ConvertTelemetry();
    const app = new Hono();
    app.use(
      "*",
      createTelemetryMiddleware(telemetry, () => "/v1/offers", {
        onLog: () => {
          throw new Error("log sink full");
        },
      }),
    );
    app.post("/v1/offers", (c) => c.json({ ok: true }));
    const res = await app.request("/v1/offers", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(telemetry.snapshot().routes[0]).toMatchObject({
      route: "POST /v1/offers",
      count: 1,
      errorCount: 0,
    });
  });
});
