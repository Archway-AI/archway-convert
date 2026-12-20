import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInMemoryHostPort } from "@archwayai/convert-host/testing";
import { createApp, type ApiDeps } from "../src/app.ts";
import type { TokenBucketConfig } from "../src/rate-limit.ts";
import {
  ADMIN_TOKEN,
  adminSessions,
  createHarness,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  type Harness,
} from "./support/harness.ts";

/** A pool whose `connect` is counted and optionally replaced. */
function countingPool(real: pg.Pool, connect?: () => Promise<pg.PoolClient>) {
  const counter = { connects: 0 };
  const pool = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "connect") {
        return () => {
          counter.connects += 1;
          return connect ? connect() : target.connect();
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { pool, counter };
}

function appWith(pool: pg.Pool, extra: Partial<ApiDeps> = {}) {
  return createApp({
    pool,
    hostPort: createInMemoryHostPort(),
    providerSecret: PROVIDER_SECRET,
    subjectHashKey: SUBJECT_KEY,
    resolveAdminSession: adminSessions,
    rateLimits: false,
    ...extra,
  });
}

describe("GET /ready coalescing (M-2)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.db.drop());

  it("runs one database probe for a burst of concurrent probes and reuses a healthy answer", async () => {
    const { pool, counter } = countingPool(h.db.pool);
    const app = appWith(pool);
    const burst = await Promise.all(Array.from({ length: 25 }, () => app.request("/ready")));
    expect(burst.map((res) => res.status)).toEqual(Array(25).fill(200));
    expect(counter.connects).toBe(1);
    expect((await app.request("/ready")).status).toBe(200);
    expect(counter.connects).toBe(1);
  });

  it("probes on every sequential request with readyCacheTtlMs 0, still coalescing concurrent ones", async () => {
    const { pool, counter } = countingPool(h.db.pool);
    const app = appWith(pool, { readyCacheTtlMs: 0 });
    for (let i = 0; i < 3; i++) expect((await app.request("/ready")).status).toBe(200);
    expect(counter.connects).toBe(3);
    await Promise.all(Array.from({ length: 10 }, () => app.request("/ready")));
    expect(counter.connects).toBe(4);
  });

  it("caches an unhealthy answer only briefly", async () => {
    const { pool, counter } = countingPool(h.db.pool, () =>
      Promise.reject(new Error("connect ECONNREFUSED")),
    );
    const app = appWith(pool);
    const burst = await Promise.all(Array.from({ length: 5 }, () => app.request("/ready")));
    expect(burst.map((res) => res.status)).toEqual(Array(5).fill(503));
    expect(counter.connects).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect((await app.request("/ready")).status).toBe(503);
    expect(counter.connects).toBe(2);
  });

  it("releases a client that is checked out only after the probe timed out, without querying it", async () => {
    let released = 0;
    let queried = 0;
    const late = {
      release: () => {
        released += 1;
      },
      query: () => {
        queried += 1;
        return Promise.resolve({ rows: [] });
      },
    } as unknown as pg.PoolClient;
    const { pool } = countingPool(
      h.db.pool,
      () => new Promise((resolve) => setTimeout(() => resolve(late), 2_200)),
    );
    const app = appWith(pool);
    const res = await app.request("/ready");
    expect(res.status).toBe(503);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(released).toBe(1);
    expect(queried).toBe(0);
  }, 10_000);

  it("tracks a slow probe past one request's deadline so a later request never connects twice", async () => {
    let released = 0;
    const late = {
      release: () => {
        released += 1;
      },
      query: () => Promise.resolve({ rows: [] }),
    } as unknown as pg.PoolClient;
    const { pool, counter } = countingPool(
      h.db.pool,
      () => new Promise((resolve) => setTimeout(() => resolve(late), 4_000)),
    );
    // A short unhealthy cache: it expires while the first probe's connect is still pending.
    const app = appWith(pool, { readyCacheTtlMs: 100 });
    const first = await app.request("/ready");
    expect(first.status).toBe(503);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(released).toBe(0);
    const second = await app.request("/ready");
    expect(second.status).toBe(503);
    expect(counter.connects).toBe(1);
    expect(released).toBe(1);
  }, 10_000);
});

describe("per-group rate limits (M-2)", () => {
  let h: Harness;
  let tenantId: string;
  const tight: TokenBucketConfig = { capacity: 2, refillPerSecond: 0.001 };

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("99701", true);
  });
  afterAll(async () => h.db.drop());

  const limited = (routes: NonNullable<Exclude<ApiDeps["rateLimits"], false>>["routes"]) =>
    appWith(h.db.pool, { rateLimits: { routes } });

  async function statuses(app: ReturnType<typeof appWith>, path: string, init: RequestInit = {}) {
    const out: number[] = [];
    for (let i = 0; i < 3; i++) out.push((await app.request(path, init)).status);
    return out;
  }

  it("sheds a /ready flood once its bucket is empty", async () => {
    const app = limited({ ready: tight });
    expect(await statuses(app, "/ready")).toEqual([200, 200, 429]);
  });

  it.each([
    ["checkoutBlocks", "/v1/checkout-blocks/render"],
    ["checkoutBlocks", "/v1/checkout-blocks/event"],
    ["commerceRender", "/v1/checkout-blocks/commerce-render"],
    ["commerceRender", "/v1/checkout-blocks/commerce-render/blocks/blk_x"],
    ["postPurchase", "/v1/post-purchase/offer"],
    ["postPurchase", "/v1/post-purchase/sign-changeset"],
  ] as const)(
    "limits unauthenticated %s traffic on %s before verifying it",
    async (group, path) => {
      const app = limited({ [group]: tight });
      const res = await statuses(app, path, { method: "POST", body: "{}" });
      expect(res.slice(0, 2)).not.toContain(429);
      expect(res[2]).toBe(429);
    },
  );

  it.each(["/oauth/start", "/v1/host/oauth/callback"])("limits %s", async (path) => {
    const app = limited({ oauth: tight });
    expect(await statuses(app, path)).toEqual([404, 404, 429]);
  });

  it("limits /v1/webhooks/*", async () => {
    const app = limited({ webhooks: tight });
    const res = await statuses(app, "/v1/webhooks/shopify", { method: "POST", body: "{}" });
    expect(res[2]).toBe(429);
  });

  it.each([
    ["GET", "/v1/metrics"],
    ["GET", "/v1/config/export"],
    ["POST", "/v1/mcp"],
    ["POST", "/v1/debug/trace-offer"],
    ["GET", "/v1/analytics/surveys"],
    ["GET", "/v1/surveys/summary"],
  ])("limits unauthenticated %s %s per IP before auth", async (method, path) => {
    const app = limited({ adminPreAuth: tight });
    expect(await statuses(app, path, { method })).toEqual([401, 401, 429]);
  });

  it("limits each authenticated principal on admin routes", async () => {
    const app = limited({ adminPrincipal: tight });
    const auth = { headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` } };
    const res = await statuses(app, "/v1/metrics", auth);
    expect(res).toEqual([200, 200, 429]);
    // Unauthenticated callers never reach the principal bucket.
    expect((await app.request("/v1/metrics")).status).toBe(401);
  });

  it("gives POST /v1/debug/trace-offer its own stricter principal bucket", async () => {
    const app = limited({ debugTrace: { capacity: 1, refillPerSecond: 0.001 } });
    const init = {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tenantId, rulesetId: "missing", context: {} }),
    };
    const first = await app.request("/v1/debug/trace-offer", init);
    expect(first.status).not.toBe(429);
    expect((await app.request("/v1/debug/trace-offer", init)).status).toBe(429);
    // The trace bucket does not throttle the sibling trace route.
    const promo = await app.request("/v1/debug/trace-promo", { ...init, body: "{}" });
    expect(promo.status).not.toBe(429);
  });

  it("keeps the defaults high enough for ordinary traffic", async () => {
    const app = appWith(h.db.pool, { rateLimits: {} });
    const res = await Promise.all(Array.from({ length: 50 }, () => app.request("/ready")));
    expect(res.every((r) => r.status === 200)).toBe(true);
  });
});
