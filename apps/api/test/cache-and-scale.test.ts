import { applyProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activeWorkspace,
  createTenantSnapshotCache,
  type WorkspaceSnapshot,
} from "../src/cache.ts";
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

const blobLoader = (n: string) => async () => ({ blob: n.repeat(1_000) });

const fakeClient = (revision: number, gate?: Promise<void>) => {
  const rows = {
    blocks: [],
    all_block_keys: [],
    rulesets: [],
    experiments: [],
    surveys: [],
    promos: [],
  };
  return {
    query: async (sql: string) => {
      if (sql.includes("snapshot_revision from convert.tenants")) {
        const row = {
          status: "active",
          config_version: 1,
          snapshot_revision: String(revision),
        };
        await gate;
        return { rows: [row] };
      }
      return { rows: [rows] };
    },
  } as never;
};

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
    expect(cache.stats()).toMatchObject({ size: 2, hits: 1, misses: 3, evictions: 1 });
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

  it("purges only the selected tenant and evicts superseded revisions once a newer one resolves", async () => {
    const cache = createTenantSnapshotCache<string>();
    const get = (id: string, version: string | number) =>
      cache.getOrLoad(id, version, async () => id);
    await get("a", 1);
    await get("a", 2);
    expect(cache.stats().size).toBe(1);
    expect((await get("a", 1)).hit).toBe(false);
    await get("a", 2);
    expect(await get("ab", 1)).toEqual({ hit: false, value: "ab" });
    expect(cache.invalidateTenant("a")).toBe(1);
    expect(await get("ab", 1)).toEqual({ hit: true, value: "ab" });
    expect((await get("a", 2)).hit).toBe(false);
    cache.clear();
    expect(cache.stats().size).toBe(0);
  });

  it("coalesces concurrent loads of a new revision key and drops the old one", async () => {
    const cache = createTenantSnapshotCache<string>();
    await cache.getOrLoad("a", "1:10", async () => "old");
    const load = vi.fn(async () => "new");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => cache.getOrLoad("a", "1:11", load)),
    );
    expect(load).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => !r.hit)).toHaveLength(1);
    expect(cache.stats().size).toBe(1);
    expect((await cache.getOrLoad("a", "1:11", load)).hit).toBe(true);
  });

  it("keeps resolved snapshots under maxBytes by evicting least recently used entries", async () => {
    const cache = createTenantSnapshotCache<{ blob: string }>({ maxBytes: 2_500 });
    await cache.getOrLoad("a", 1, blobLoader("a"));
    await cache.getOrLoad("b", 1, blobLoader("b"));
    expect((await cache.getOrLoad("a", 1, blobLoader("a"))).hit).toBe(true);
    await cache.getOrLoad("c", 1, blobLoader("c"));
    const stats = cache.stats();
    expect(stats.bytes).toBeLessThanOrEqual(2_500);
    expect(stats.size).toBe(2);
    // "b" was least recently used.
    expect((await cache.getOrLoad("b", 1, blobLoader("b"))).hit).toBe(false);
    // A single snapshot over the cap is served but never retained.
    const huge = await cache.getOrLoad("z", 1, async () => ({ blob: "z".repeat(10_000) }));
    expect(huge.hit).toBe(false);
    expect(cache.stats().bytes).toBeLessThanOrEqual(2_500);
    expect((await cache.getOrLoad("z", 1, async () => ({ blob: "z" }))).hit).toBe(false);
  });

  it("prunes expired entries when a new snapshot is stored", async () => {
    let now = 0;
    const cache = createTenantSnapshotCache<string>({ ttlMs: 10, nowMs: () => now });
    await cache.getOrLoad("a", 1, async () => "a");
    await cache.getOrLoad("b", 1, async () => "b");
    now = 50;
    await cache.getOrLoad("c", 1, async () => "c");
    expect(cache.stats().size).toBe(1);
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

  it("keeps valid entries and exact byte accounting when an oversized snapshot resolves", async () => {
    const cache = createTenantSnapshotCache<{ blob: string }>({ maxBytes: 600 });
    await cache.getOrLoad("a", 1, async () => ({ blob: "a".repeat(100) }));
    await cache.getOrLoad("b", 1, async () => ({ blob: "b".repeat(100) }));
    const valid = cache.stats().bytes;
    expect(valid).toBeGreaterThan(0);
    const huge = await cache.getOrLoad("c", 1, async () => ({ blob: "c".repeat(2_000) }));
    expect(huge.hit).toBe(false);
    expect(cache.stats()).toMatchObject({ size: 2, bytes: valid, evictions: 0 });
    expect((await cache.getOrLoad("a", 1, async () => ({ blob: "x" }))).hit).toBe(true);
    expect((await cache.getOrLoad("b", 1, async () => ({ blob: "x" }))).hit).toBe(true);
  });

  it("never evicts a resolved snapshot to make room for an oversized load", async () => {
    const cache = createTenantSnapshotCache<{ blob: string }>({ maxEntries: 1, maxBytes: 600 });
    await cache.getOrLoad("a", 1, async () => ({ blob: "a".repeat(5) }));
    expect(cache.stats()).toMatchObject({ size: 1 });
    const huge = await cache.getOrLoad("b", 1, async () => ({ blob: "b".repeat(2_000) }));
    expect(huge.hit).toBe(false);
    expect(cache.stats()).toMatchObject({ size: 1, evictions: 0 });
    expect((await cache.getOrLoad("a", 1, async () => ({ blob: "x" }))).hit).toBe(true);
    expect(cache.stats().evictions).toBe(0);
  });

  it("does not let a delayed older revision displace a newer cached one", async () => {
    const cache = createTenantSnapshotCache<string>();
    // Revision 9 "saw" its tenant row, then paused before getOrLoad.
    const epoch9 = cache.epoch("a");
    await cache.getOrLoad("a", "1:10", async () => "r10", {
      revisionTuple: [1n, 10n],
      epoch: cache.epoch("a"),
    });
    const late = await cache.getOrLoad("a", "1:9", async () => "r9", {
      revisionTuple: [1n, 9n],
      epoch: epoch9,
    });
    expect(late).toEqual({ hit: false, value: "r9" });
    expect(cache.stats()).toMatchObject({ size: 1, evictions: 0 });
    expect(await cache.getOrLoad("a", "1:10", async () => "x")).toEqual({
      hit: true,
      value: "r10",
    });
  });

  it("does not repopulate from a lookup that raced an invalidation", async () => {
    const cache = createTenantSnapshotCache<string>();
    const startEpoch = cache.epoch("a");
    cache.invalidateTenant("a");
    expect(cache.epoch("a")).not.toBe(startEpoch);
    await cache.getOrLoad("a", "1:5", async () => "stale", {
      revisionTuple: [1n, 5n],
      epoch: startEpoch,
    });
    expect(cache.stats().size).toBe(0);
    const clearEpoch = cache.epoch("b");
    cache.clear();
    await cache.getOrLoad("b", 1, async () => "stale", { epoch: clearEpoch });
    expect(cache.stats().size).toBe(0);
  });

  describe("activeWorkspace revision race", () => {
    it("keeps revision 10 cached when a lookup that saw revision 9 resumes late", async () => {
      const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      const slow = activeWorkspace(fakeClient(9, gate), "t1", cache);
      const fresh = await activeWorkspace(fakeClient(10), "t1", cache);
      expect(fresh?.revision).toBe("10");
      resume();
      expect((await slow)?.revision).toBe("9");
      expect(cache.stats()).toMatchObject({ size: 1, evictions: 0 });
      expect((await cache.getOrLoad("t1", "1:10", async () => fresh!)).hit).toBe(true);
    });

    it("does not repopulate from a lookup delayed across invalidateTenant", async () => {
      const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      const slow = activeWorkspace(fakeClient(9, gate), "t1", cache);
      cache.invalidateTenant("t1");
      resume();
      await slow;
      expect(cache.stats().size).toBe(0);
    });
  });

  it("never goes negative on bytes with ttlMs 0 and an oversized entry", async () => {
    const cache = createTenantSnapshotCache<{ blob: string }>({ maxBytes: 150, ttlMs: 0 });
    await cache.getOrLoad("a", 1, async () => ({ blob: "a".repeat(1_000) }));
    await cache.getOrLoad("b", 1, async () => ({ blob: "b" }));
    expect(cache.stats()).toMatchObject({ size: 0, bytes: 0 });
  });

  it("sizes snapshots by UTF-8 bytes", async () => {
    const cache = createTenantSnapshotCache<{ t: string }>({ maxBytes: 205 });
    await cache.getOrLoad("a", 1, async () => ({ t: "界".repeat(100) }));
    // 300 payload bytes alone exceed 205, though the string has only 100 UTF-16 units.
    expect(cache.stats()).toMatchObject({ size: 0, bytes: 0 });
    const roomy = createTenantSnapshotCache<{ t: string }>({ maxBytes: 10_000 });
    await roomy.getOrLoad("a", 1, async () => ({ t: "界".repeat(100) }));
    expect(roomy.stats().bytes).toBeGreaterThan(300);
  });

  it("does not let an older pending revision evict a newer resolved one", async () => {
    const cache = createTenantSnapshotCache<string>();
    let finishOld!: (value: string) => void;
    const old = cache.getOrLoad(
      "a",
      "1:9",
      () => new Promise<string>((resolve) => (finishOld = resolve)),
    );
    expect(await cache.getOrLoad("a", "1:10", async () => "new")).toEqual({
      hit: false,
      value: "new",
    });
    finishOld("old");
    expect(await old).toEqual({ hit: false, value: "old" });
    const third = vi.fn(async () => "third");
    expect(await cache.getOrLoad("a", "1:10", third)).toEqual({ hit: true, value: "new" });
    expect(third).not.toHaveBeenCalled();
    expect(cache.stats().size).toBe(1);
  });

  it("does not store a load that was in flight when its tenant was invalidated or the cache cleared", async () => {
    const cache = createTenantSnapshotCache<string>();
    let finish!: (value: string) => void;
    const inFlight = cache.getOrLoad(
      "a",
      1,
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    cache.invalidateTenant("a");
    finish("stale");
    await inFlight;
    expect(cache.stats().size).toBe(0);
    let finish2!: (value: string) => void;
    const second = cache.getOrLoad(
      "b",
      1,
      () => new Promise<string>((resolve) => (finish2 = resolve)),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    cache.clear();
    finish2("stale");
    await second;
    expect(cache.stats()).toMatchObject({ size: 0, bytes: 0 });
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
        await client.query("update convert.tenants set status='paused' where workspace_id=$1", [a]);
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

  it("single-flights 20 concurrent requests after a snapshot_revision bump without a config_version change", async () => {
    const tenant = await h.provisionTenant("revision-bump", false);
    await applyProfile(h.db.pool, tenant, profile("bump"), { expectedVersion: 0, actor: "test" });
    const cache = createTenantSnapshotCache<WorkspaceSnapshot>();
    let snapshotLoads = 0;
    const countingPool = {
      connect: async () => {
        const client = await h.db.pool.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        const release = client.release.bind(client);
        (client as { query: unknown }).query = (...args: unknown[]) => {
          const text = typeof args[0] === "string" ? args[0] : "";
          if (text.includes("json_agg(config_json")) snapshotLoads++;
          return query(...args);
        };
        (client as { release: unknown }).release = (destroy?: boolean) => {
          (client as { query: unknown }).query = query;
          (client as { release: unknown }).release = release;
          release(destroy);
        };
        return client;
      },
    } as unknown as typeof h.db.pool;
    const read = () =>
      withTenantTransaction(
        countingPool,
        tenant,
        (client) => activeWorkspace(client, tenant, cache),
        { readOnly: true, isolationLevel: "repeatable read" },
      );

    const first = await read();
    expect(snapshotLoads).toBe(1);
    const before = await h.db.pool.query<{ config_version: number; snapshot_revision: string }>(
      "select config_version, snapshot_revision from convert.tenants where workspace_id = $1",
      [tenant],
    );
    await h.db.pool.query(
      "update convert.tenants set snapshot_revision = snapshot_revision + 1 where workspace_id = $1",
      [tenant],
    );
    const after = await h.db.pool.query<{ config_version: number; snapshot_revision: string }>(
      "select config_version, snapshot_revision from convert.tenants where workspace_id = $1",
      [tenant],
    );
    expect(after.rows[0]?.config_version).toBe(before.rows[0]?.config_version);
    expect(after.rows[0]?.snapshot_revision).not.toBe(before.rows[0]?.snapshot_revision);

    const results = await Promise.all(Array.from({ length: 20 }, read));
    expect(snapshotLoads).toBe(2);
    expect(new Set(results.map((r) => r?.revision))).toEqual(
      new Set([after.rows[0]?.snapshot_revision]),
    );
    expect(results[0]?.revision).not.toBe(first?.revision);
    expect(cache.stats().size).toBe(1);

    expect((await read())?.revision).toBe(after.rows[0]?.snapshot_revision);
    expect(snapshotLoads).toBe(2);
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
          (workspace_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence)
         values ($1,$2,$3,$4,10,0.2,0.5)`,
        [tenant, P(1), P(4), V(4)],
      );
    });
    expect(await read()).toMatchObject({ candidates: [{ variantId: V(4) }] });
    expect(snapshotCache.stats().hits).toBe(hits + 1);
    await withTenantTransaction(h.db.pool, tenant, async (client) => {
      await client.query("update convert.rulesets set enabled=false where workspace_id=$1", [
        tenant,
      ]);
    });
    expect((await request(h, tenant, "offers")).status).toBe(404);
  });
});
