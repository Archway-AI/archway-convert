import { applyProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTenantSnapshotCache, type WorkspaceSnapshot } from "../src/cache.ts";
import { createApp } from "../src/app.ts";
import { signPayload } from "../src/signature.ts";
import {
  adminSessions,
  SUBJECT_KEY,
  createHarness,
  type Harness,
  nowSeconds,
  P,
  PROVIDER_SECRET,
  V,
} from "./support/harness.ts";

describe("tenant snapshot cache", () => {
  it("refreshes LRU order on hits without extending the TTL", async () => {
    let now = 0;
    const cache = createTenantSnapshotCache<{ id: string }>({
      maxEntries: 2,
      ttlMs: 10,
      nowMs: () => now,
    });
    const get = (id: string) => cache.getOrLoad(id, 1, async () => ({ id }));
    const first = await get("a");
    expect(first.hit).toBe(false);
    expect(Object.isFrozen(first.value)).toBe(true);
    await get("b");
    now = 9;
    expect((await get("a")).hit).toBe(true);
    await get("c");
    expect(cache.stats()).toEqual({ size: 2, hits: 1, misses: 3, evictions: 1 });
    expect((await get("a")).hit).toBe(true);
    expect((await get("b")).hit).toBe(false);
    now = 11;
    expect((await get("a")).hit).toBe(false);
    expect((await get("b")).hit).toBe(true);
  });

  it("coalesces 20 simultaneous misses and retries after a failed load", async () => {
    const cache = createTenantSnapshotCache<number>();
    const load = vi.fn(async () => 42);
    const requests = Array.from({ length: 20 }, () => cache.getOrLoad("a", 1, load));
    const results = await Promise.all(requests);
    expect(load).toHaveBeenCalledTimes(1);
    expect(results.every(({ value }) => value === 42)).toBe(true);
    expect(cache.stats()).toMatchObject({ hits: 19, misses: 1 });
    await expect(
      cache.getOrLoad("a", 2, async () => {
        throw new Error("load failed");
      }),
    ).rejects.toThrow("load failed");
    expect(await cache.getOrLoad("a", 2, load)).toEqual({ value: 42, hit: false });
  });

  it("purges all versions of only the selected tenant", async () => {
    const cache = createTenantSnapshotCache<string>();
    const get = (id: string, version: number) => cache.getOrLoad(id, version, async () => id);
    await get("a", 1);
    await get("a", 2);
    expect(await get("ab", 1)).toEqual({ hit: false, value: "ab" });
    expect(cache.invalidateTenant("a")).toBe(2);
    expect(await get("ab", 1)).toEqual({ hit: true, value: "ab" });
    expect((await get("a", 2)).hit).toBe(false);
    cache.clear();
    expect(cache.stats().size).toBe(0);
  });

  it("does not let an invalidated pending load overwrite a replacement", async () => {
    const cache = createTenantSnapshotCache<string>();
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const old = cache.getOrLoad("a", 1, () => pending);
    cache.invalidateTenant("a");
    await cache.getOrLoad("a", 1, async () => "new");
    finish("old");
    await old;
    expect(await cache.getOrLoad("a", 1, async () => "unexpected")).toEqual({
      hit: true,
      value: "new",
    });
  });
});

const slot = "thank_you_after_details";
function profile(
  label: string,
  action: { type: string; variantIds?: string[] } = { type: "static_variants", variantIds: [V(4)] },
) {
  return {
    schemaVersion: "1.0.0",
    host: { adapter: "shopify", deployment: "shopify" },
    rulesets: [
      {
        id: "picks",
        name: "Picks",
        rules: [
          {
            id: label,
            match: "all",
            conditions: [{ type: "cart_contains_product", operator: "all", productIds: [P(1)] }],
            action,
          },
        ],
      },
    ],
    blocks: [
      {
        key: "suggestion",
        surface: "thank_you",
        slot,
        blockType: "upsell_offer",
        rulesetKey: "picks",
        heading: label,
        ctaLabel: "Add",
      },
    ],
    promoPlacements: [{ key: "bar", kind: "promo_bar", enabled: true, messages: [label] }],
  };
}

const endpoints = ["offers", "promos", "checkout-blocks/commerce-render"] as const;
type Endpoint = (typeof endpoints)[number];

function request(h: Harness, tenantId: string, route: Endpoint, product = 1) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-test-store": tenantId,
  };
  const line = { productId: P(product), variantId: V(product), quantity: 1 };
  let body = "{}";
  if (route === "offers") {
    body = JSON.stringify({
      rulesetId: "picks",
      context: {
        cart: {
          currencyCode: "USD",
          subtotalCents: 500,
          lines: [{ ...line, lineId: "a", unitPriceCents: 500 }],
        },
      },
    });
  } else if (route === "checkout-blocks/commerce-render") {
    body = JSON.stringify({
      orgId: tenantId,
      clientId: "test",
      slot,
      cartToken: "sample",
      cartLines: [line],
      currencyCode: "USD",
      subtotal: "5.00",
    });
    const timestamp = nowSeconds();
    headers["x-archway-timestamp"] = timestamp;
    headers["x-archway-signature"] = signPayload(PROVIDER_SECRET, body, timestamp);
    headers["x-archway-client-id"] = "test";
    headers["x-archway-org-id"] = tenantId;
  }
  return h.app.request("/v1/" + route, { method: "POST", headers, body });
}

describe("PG18 storefront workspace snapshots", () => {
  let h: Harness;
  const snapshotCache = createTenantSnapshotCache<WorkspaceSnapshot>();
  beforeAll(async () => {
    const deps = {
      snapshotCache,
      resolveStorefrontSession: (req: Request) => ({ tenantId: req.headers.get("x-test-store")! }),
    };
    h = await createHarness(deps);
  });
  afterAll(async () => h.db.drop());

  it.each(endpoints)(
    "%s isolates tenants, refreshes on apply and fails closed on pause",
    async (route) => {
      const a = await h.provisionTenant("a-" + endpoints.indexOf(route), false);
      const b = await h.provisionTenant("b-" + endpoints.indexOf(route), false);
      const apply = async (id: string, label: string, expectedVersion: number) => {
        const result = await applyProfile(h.db.pool, id, profile(label), {
          expectedVersion,
          actor: "test",
        });
        expect(result.version).toBe(expectedVersion + 1);
      };
      await apply(a, "alpha", 0);
      await apply(b, "bravo", 0);
      const { hits, misses } = snapshotCache.stats();
      const read = async (id: string) => {
        const res = await request(h, id, route);
        expect(res.status).toBe(200);
        return res.text();
      };
      const first = await read(a);
      expect(first).toContain("alpha");
      expect(snapshotCache.stats().misses).toBe(misses + 1);
      expect(await read(a)).toBe(first);
      expect(snapshotCache.stats().hits).toBe(hits + 1);
      expect(await read(b)).toContain("bravo");
      expect(snapshotCache.stats().misses).toBe(misses + 2);

      await apply(a, "updated", 1);
      expect(await read(a)).toContain("updated");
      expect(snapshotCache.stats().misses).toBe(misses + 3);
      const warm = snapshotCache.stats();
      await withTenantTransaction(h.db.pool, a, async (client) => {
        await client.query("update convert.tenants set status='paused' where tenant_id=$1", [a]);
      });
      const paused = await request(h, a, route);
      if (route === "offers") {
        expect(paused.status).toBe(404);
        expect(await paused.json()).toEqual({ error: "ruleset_not_found" });
      } else if (route === "promos") {
        expect(paused.status).toBe(200);
        expect(await paused.json()).toEqual({ promos: [] });
      } else {
        expect(paused.status).toBe(204);
      }
      expect(snapshotCache.stats().hits).toBe(warm.hits);
      expect(await read(b)).toContain("bravo");
    },
  );

  it("supports opting out of caching without changing the storefront response", async () => {
    const tenant = await h.provisionTenant("uncached", false);
    await applyProfile(h.db.pool, tenant, profile("uncached"), {
      expectedVersion: 0,
      actor: "test",
    });
    const deps = {
      pool: h.db.pool,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      hostPort: h.hostPort,
      snapshotCache: false as const,
      resolveStorefrontSession: () => ({ tenantId: tenant }),
    };
    const uncached = { ...h, app: createApp(deps) };
    for (const route of endpoints) {
      const warm = await request(h, tenant, route);
      expect(warm.status).toBe(200);
      const before = snapshotCache.stats();
      expect(await (await request(uncached, tenant, route)).text()).toBe(await warm.text());
      expect(snapshotCache.stats()).toEqual(before);
    }
  });

  it("shares a workspace across routes while evaluating each cart independently", async () => {
    const tenant = await h.provisionTenant("shared", false);
    await applyProfile(h.db.pool, tenant, profile("shared"), { expectedVersion: 0, actor: "test" });
    const { hits, misses } = snapshotCache.stats();
    for (const route of endpoints) {
      expect(await (await request(h, tenant, route)).text()).toContain("shared");
    }
    expect(await (await request(h, tenant, "offers", 3)).json()).toMatchObject({
      candidates: [],
      matchedRuleIds: [],
    });
    expect((await request(h, tenant, "checkout-blocks/commerce-render", 3)).status).toBe(204);
    expect(snapshotCache.stats()).toMatchObject({ hits: hits + 4, misses: misses + 1 });
  });

  it("reads new co-purchase edges on a hit and honors direct definition changes", async () => {
    const tenant = await h.provisionTenant("graph", false);
    await applyProfile(h.db.pool, tenant, profile("related", { type: "copurchase" }), {
      expectedVersion: 0,
      actor: "test",
    });
    const read = async () => (await request(h, tenant, "offers")).json();
    expect(await read()).toMatchObject({ candidates: [] });
    const { hits } = snapshotCache.stats();
    await withTenantTransaction(h.db.pool, tenant, async (client) => {
      await client.query(
        `insert into convert.copurchase_edges
          (tenant_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
         values ($1,$2,$3,$4,10,0.2,0.5)`,
        [tenant, P(1), P(4), V(4)],
      );
    });
    expect(await read()).toMatchObject({ candidates: [{ variantId: V(4) }] });
    expect(snapshotCache.stats().hits).toBe(hits + 1);
    await withTenantTransaction(h.db.pool, tenant, async (client) => {
      await client.query("update convert.rulesets set enabled=false where tenant_id=$1", [tenant]);
    });
    expect((await request(h, tenant, "offers")).status).toBe(404);
  });
});
