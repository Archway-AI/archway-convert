import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createActiveTenantCache, createTenantSnapshotCache } from "../src/cache.ts";
import { hostLifecycleRoutes } from "../src/routes/host-lifecycle.ts";
import { webhooksRoutes } from "../src/routes/webhooks.ts";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

/** Records every SQL text sent through the harness pool while `run` executes. */
async function recordQueries(h: Harness, run: () => Promise<void>): Promise<string[]> {
  const log: string[] = [];
  const pool = h.db.pool;
  const originalConnect = pool.connect.bind(pool) as () => Promise<import("pg").PoolClient>;
  (pool as { connect: unknown }).connect = async () => {
    const client = await originalConnect();
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    const release = client.release.bind(client);
    (client as { query: unknown }).query = (...args: unknown[]) => {
      const first = args[0];
      log.push(typeof first === "string" ? first : ((first as { text?: string }).text ?? ""));
      return query(...args);
    };
    (client as { release: unknown }).release = (destroy?: boolean) => {
      (client as { query: unknown }).query = query;
      (client as { release: unknown }).release = release;
      release(destroy);
    };
    return client;
  };
  try {
    await run();
  } finally {
    (pool as { connect: unknown }).connect = originalConnect;
  }
  return log;
}

describe("hot-path DB round trips", () => {
  let h: Harness;
  let tenantId: string;
  beforeAll(async () => {
    h = await createHarness({
      resolveAdminSession: (token) =>
        token === ADMIN_TOKEN.reveal() ? { actor: "reader", allowedTenantIds: [tenantId] } : null,
    });
    tenantId = await h.provisionTenant("hot", false);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.experiments(workspace_id,key,name,surface,slot,status,variants_json)
         values ($1,'cart','Cart','cart','top','running','[{"variantKey":"b","weight":50,"isHoldout":false},{"variantKey":"a","weight":50,"isHoldout":true}]')`,
        [tenantId],
      );
      await client.query(
        `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,slot,currency_code)
         select $1,'cart',case when n<=50 then 'a' else 'b' end,n::text,'top','USD' from generate_series(1,100) n`,
        [tenantId],
      );
    });
  });
  afterAll(async () => h.db.drop());

  it("serves /v1/analytics/overview in ONE query inside a 5s statement timeout", async () => {
    let status = 0;
    const log = await recordQueries(h, async () => {
      const res = await h.app.request(`/v1/analytics/overview?tenantId=${tenantId}&days=30`, {
        headers: { authorization: "Bearer " + ADMIN_TOKEN.reveal() },
      });
      status = res.status;
      const body = (await res.json()) as { experiments: unknown[]; activeExperimentsCount: number };
      expect(body.activeExperimentsCount).toBe(1);
      expect(body.experiments).toHaveLength(1);
    });
    expect(status).toBe(200);
    // One setup round-trip, ONE overview query (was three), commit.
    expect(log).toHaveLength(3);
    expect(log[0]).toContain("set_config('statement_timeout', '5000', true)");
    expect(log[1]).toContain("experiment_exposures");
    expect(log[1]).toContain("survey_impressions");
    expect(log[1]).toContain("convert.experiments");
  });

  it("serves survey summaries inside a 5s statement timeout", async () => {
    const log = await recordQueries(h, async () => {
      const res = await h.app.request(`/v1/surveys/summary?tenantId=${tenantId}&days=30`, {
        headers: { authorization: "Bearer " + ADMIN_TOKEN.reveal() },
      });
      expect(res.status).toBe(200);
    });
    expect(log[0]).toContain("set_config('statement_timeout', '5000', true)");
  });
});

describe("checkout-block events skip the tenant status read while the tenant is known active", () => {
  let h: Harness;
  let tenantId: string;
  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("events", false);
  });
  afterAll(async () => h.db.drop());

  const event = () =>
    h.signedPost("/v1/checkout-blocks/event", {
      tenantId,
      cartToken: "cart-1",
      slot: "thank_you_after_details",
      surface: "thank_you",
      blockKey: "blk_a",
      event: "view",
    });
  const statusReads = (log: string[]) =>
    log.filter((sql) => sql.includes("select status from convert.tenants")).length;

  it("reads the tenant once for repeated events, and never caches an inactive tenant", async () => {
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query("update convert.tenants set status = 'paused' where workspace_id = $1", [
        tenantId,
      ]),
    );
    const paused = await recordQueries(h, async () => {
      expect((await event()).status).toBe(403);
      expect((await event()).status).toBe(403);
    });
    // A negative answer is always re-checked, so reactivation is immediate.
    expect(statusReads(paused)).toBe(2);

    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query("update convert.tenants set status = 'active' where workspace_id = $1", [
        tenantId,
      ]),
    );
    const active = await recordQueries(h, async () => {
      for (let i = 0; i < 5; i++) expect((await event()).status).toBe(200);
    });
    expect(statusReads(active)).toBe(1);
  });
});

describe("checkout-block event activity cache honors tenant invalidation", () => {
  let h: Harness;
  let tenantId: string;
  const snapshotCache = createTenantSnapshotCache<never>();
  beforeAll(async () => {
    h = await createHarness({ snapshotCache: snapshotCache as never });
    tenantId = await h.provisionTenant("inval", false);
  });
  afterAll(async () => h.db.drop());

  const event = () =>
    h.signedPost("/v1/checkout-blocks/event", {
      tenantId,
      cartToken: "cart-1",
      slot: "thank_you_after_details",
      surface: "thank_you",
      blockKey: "blk_a",
      event: "view",
    });
  const setStatus = (status: string) =>
    withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query("update convert.tenants set status = $2 where workspace_id = $1", [
        tenantId,
        status,
      ]),
    );

  it("re-reads the status immediately after snapshot invalidation instead of waiting out the TTL", async () => {
    expect((await event()).status).toBe(200);
    await setStatus("uninstalled");
    // Still within the TTL: the stale confirmation is served until something invalidates the tenant.
    expect((await event()).status).toBe(200);
    snapshotCache.invalidateTenant(tenantId);
    expect((await event()).status).toBe(403);
    await setStatus("active");
  });

  it("does not repopulate from a status read that was in flight during an invalidation", async () => {
    snapshotCache.invalidateTenant(tenantId);
    const pool = h.db.pool;
    const originalConnect = pool.connect.bind(pool) as () => Promise<import("pg").PoolClient>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reachedRead!: () => void;
    const reached = new Promise<void>((resolve) => (reachedRead = resolve));
    (pool as { connect: unknown }).connect = async () => {
      const client = await originalConnect();
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      (client as { query: unknown }).query = async (...args: unknown[]) => {
        const first = args[0];
        const text = typeof first === "string" ? first : ((first as { text?: string }).text ?? "");
        const result = await query(...args);
        if (text.includes("select status from convert.tenants")) {
          reachedRead();
          await gate;
        }
        return result;
      };
      return client;
    };
    let inFlight: Promise<Response>;
    try {
      inFlight = event();
      await reached;
      // The read already returned 'active'; the tenant is invalidated before the route can cache it.
      snapshotCache.invalidateTenant(tenantId);
      release();
      expect((await inFlight).status).toBe(200);
    } finally {
      (pool as { connect: unknown }).connect = originalConnect;
    }
    await setStatus("uninstalled");
    expect((await event()).status).toBe(403);
    await setStatus("active");
  });
});

describe("active tenant cache and snapshot invalidation", () => {
  it("is cleared at once by snapshot invalidation and rejects a stale in-flight confirmation", () => {
    const snapshots = createTenantSnapshotCache<string>();
    const cache = createActiveTenantCache({ snapshotCache: snapshots });
    cache.markActive("t");
    expect(cache.isKnownActive("t")).toBe(true);
    snapshots.invalidateTenant("t");
    expect(cache.isKnownActive("t")).toBe(false);

    const gen = cache.generation("t");
    snapshots.invalidateTenant("t");
    cache.markActive("t", gen);
    expect(cache.isKnownActive("t")).toBe(false);
    cache.markActive("t", cache.generation("t"));
    expect(cache.isKnownActive("t")).toBe(true);

    const clearGen = cache.generation("t");
    snapshots.clear();
    expect(cache.isKnownActive("t")).toBe(false);
    cache.markActive("t", clearGen);
    expect(cache.isKnownActive("t")).toBe(false);
  });

  it("expires confirmations after the TTL and honors invalidation", () => {
    let now = 0;
    const cache = createActiveTenantCache({ ttlMs: 5_000, nowMs: () => now });
    expect(cache.isKnownActive("t")).toBe(false);
    cache.markActive("t");
    expect(cache.isKnownActive("t")).toBe(true);
    now = 4_999;
    expect(cache.isKnownActive("t")).toBe(true);
    now = 5_000;
    expect(cache.isKnownActive("t")).toBe(false);
    cache.markActive("t");
    cache.invalidate("t");
    expect(cache.isKnownActive("t")).toBe(false);
  });

  it("bounds its size", () => {
    const cache = createActiveTenantCache({ maxEntries: 2 });
    for (const id of ["a", "b", "c"]) cache.markActive(id);
    expect(cache.isKnownActive("a")).toBe(false);
    expect(cache.isKnownActive("c")).toBe(true);
  });
});

describe("activeTenants is flushed only by successful lifecycle events", () => {
  const warm = () => {
    const active = createActiveTenantCache();
    active.markActive("other-tenant");
    return active;
  };
  const receiverApp = (
    active: ReturnType<typeof warm>,
    status: number,
    behavior: "respond" | "throw" = "respond",
  ) =>
    new Hono().route(
      "/v1/webhooks",
      webhooksRoutes(
        {
          webhooks: {
            shopifyReceiver: {
              receive: async () => {
                if (behavior === "throw") throw new Error("boom");
                return { status, outcome: "x" };
              },
            },
          },
        } as never,
        active,
      ),
    );
  const post = (app: Hono, topic?: string) =>
    app.request("/v1/webhooks/shopify", {
      method: "POST",
      body: "{}",
      headers: topic === undefined ? {} : { "x-shopify-topic": topic },
    });

  it("keeps active tenants on 400/401/403/404/429 webhooks even with a lifecycle topic", async () => {
    for (const status of [400, 401, 403, 404, 413, 429]) {
      const active = warm();
      await post(receiverApp(active, status), "app/uninstalled");
      expect(active.isKnownActive("other-tenant")).toBe(true);
    }
    const active = warm();
    const bare = new Hono().route("/v1/webhooks", webhooksRoutes({} as never, active));
    expect((await post(bare, "shop/redact")).status).toBe(404);
    expect(active.isKnownActive("other-tenant")).toBe(true);
  });

  it("keeps active tenants on a normal orders/create 200 or a missing topic", async () => {
    for (const topic of ["orders/create", undefined, "garbage"]) {
      const active = warm();
      expect((await post(receiverApp(active, 200), topic)).status).toBe(200);
      expect(active.isKnownActive("other-tenant")).toBe(true);
    }
  });

  it("invalidates on a successful app/uninstalled or shop/redact, case-insensitively", async () => {
    for (const topic of ["app/uninstalled", "SHOP/REDACT"]) {
      const active = warm();
      expect((await post(receiverApp(active, 200), topic)).status).toBe(200);
      expect(active.isKnownActive("other-tenant")).toBe(false);
    }
    const active = warm();
    const res = await post(receiverApp(active, 200, "throw"), "app/uninstalled");
    expect(res.status).toBe(500);
    expect(active.isKnownActive("other-tenant")).toBe(false);
  });

  it("does not flush on a body-read error, but does flush when receiver.receive throws", async () => {
    for (const topic of ["app/uninstalled", "shop/redact"]) {
      const readFailure = warm();
      let received = false;
      const app = new Hono().route(
        "/v1/webhooks",
        webhooksRoutes(
          {
            webhooks: {
              shopifyReceiver: {
                receive: async () => {
                  received = true;
                  return { status: 200, outcome: "x" };
                },
              },
            },
          } as never,
          readFailure,
        ),
      );
      const body = new ReadableStream({
        start(controller) {
          controller.error(new Error("body read failed"));
        },
      });
      const res = await app.request("/v1/webhooks/shopify", {
        method: "POST",
        body,
        duplex: "half",
        headers: { "x-shopify-topic": topic },
      } as RequestInit);
      expect(res.status).toBe(500);
      expect(received).toBe(false);
      expect(readFailure.isKnownActive("other-tenant")).toBe(true);

      const receiveThrow = warm();
      const thrown = await post(receiverApp(receiveThrow, 200, "throw"), topic);
      expect(thrown.status).toBe(500);
      expect(receiveThrow.isKnownActive("other-tenant")).toBe(false);
    }
  });

  it("flushes on a successful OAuth callback but not on 404 or failed ones", async () => {
    const unconfigured = warm();
    const none = new Hono().route("/", hostLifecycleRoutes({}, unconfigured));
    expect((await none.request("/oauth/callback?code=1")).status).toBe(404);
    expect(unconfigured.isKnownActive("other-tenant")).toBe(true);

    for (const status of [400, 401, 403]) {
      const active = warm();
      const app = new Hono().route(
        "/",
        hostLifecycleRoutes(
          {
            oauthHandler: {
              start: async () => new Response(null, { status: 302 }),
              callback: async () => new Response(null, { status }),
            },
          },
          active,
        ),
      );
      expect((await app.request("/oauth/callback")).status).toBe(status);
      expect(active.isKnownActive("other-tenant")).toBe(true);
    }
    const ok = warm();
    const app = new Hono().route(
      "/",
      hostLifecycleRoutes(
        {
          oauthHandler: {
            start: async () => new Response(null, { status: 302 }),
            callback: async () => new Response(null, { status: 302 }),
          },
        },
        ok,
      ),
    );
    await app.request("/oauth/callback");
    expect(ok.isKnownActive("other-tenant")).toBe(false);
  });
});
