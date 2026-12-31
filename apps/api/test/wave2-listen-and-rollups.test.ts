import { EventEmitter } from "node:events";
import { applyProfile } from "@archwayai/convert-config";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { createInMemoryHostPort } from "@archwayai/convert-host/testing";
import type { Hono } from "hono";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../../packages/db/test/support/db.ts";
import { createApp } from "../src/app.ts";
import {
  createActiveTenantCache,
  createTenantSnapshotCache,
  SNAPSHOT_NOTIFY_CHANNEL,
  SNAPSHOT_PING_CHANNEL,
  startSnapshotInvalidationListener,
  type SnapshotListenClient,
  type WorkspaceSnapshot,
} from "../src/cache.ts";
import { loadAnalyticsOverview } from "../src/growth-reads.ts";
import { parseRuntimeEnv, summarizeRuntimeConfig } from "../src/runtime/env.ts";
import { createPgQuizDeps } from "../src/runtime/quiz-pg.ts";
import { bootConvertApiServer } from "../src/runtime/serve.ts";
import { ConvertTelemetry } from "../src/telemetry.ts";
import { signStorefrontSessionToken } from "../src/storefront-auth.ts";
import {
  adminSessions,
  loadPilotProfile,
  P,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  V,
} from "./support/harness.ts";

const PROBE = "snapshot_revision from convert.tenants";
const SESSION_SECRET = "s".repeat(32);

function spyPool(pool: pg.Pool) {
  const queries: string[] = [];
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);
  const wrappedClients = new Map<pg.PoolClient, typeof pool.query>();
  (pool as unknown as { query: typeof pool.query }).query = ((...args: unknown[]) => {
    const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
    if (sql) queries.push(sql);
    return (origQuery as (...a: unknown[]) => unknown)(...args);
  }) as typeof pool.query;
  (pool as unknown as { connect: typeof pool.connect }).connect = (async () => {
    const client = await origConnect();
    if (!wrappedClients.has(client)) {
      const cQuery = client.query.bind(client);
      wrappedClients.set(client, client.query);
      (client as unknown as { query: typeof client.query }).query = ((...args: unknown[]) => {
        const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
        if (sql) queries.push(sql);
        return (cQuery as (...a: unknown[]) => unknown)(...args);
      }) as typeof client.query;
    }
    return client;
  }) as typeof pool.connect;
  return {
    queries,
    count: (needle: string) => queries.filter((sql) => sql.includes(needle)).length,
    reset: () => {
      queries.length = 0;
    },
    restore: () => {
      pool.query = origQuery;
      pool.connect = origConnect;
      for (const [client, original] of wrappedClients) {
        client.query = original;
      }
      wrappedClients.clear();
    },
  };
}

class FakeListenClient extends EventEmitter implements SnapshotListenClient {
  connected = false;
  ended = false;
  destroyed = false;
  failConnect = false;
  failHeartbeat = false;
  hangEnd = false;
  queries: string[] = [];

  async connect(): Promise<void> {
    if (this.failConnect) throw new Error("connect refused");
    this.connected = true;
  }

  async query(sql: string): Promise<void> {
    this.queries.push(sql);
    if (sql === "SELECT 1" && this.failHeartbeat) throw new Error("heartbeat failed");
  }

  async end(): Promise<void> {
    if (this.hangEnd) {
      await new Promise(() => {});
    }
    this.ended = true;
    this.connected = false;
  }

  destroy(): void {
    this.destroyed = true;
    this.connected = false;
  }

  drop(): void {
    this.connected = false;
    this.emit("error", new Error("connection terminated"));
  }

  notify(payload: string | undefined, channel = SNAPSHOT_NOTIFY_CHANNEL): void {
    this.emit("notification", { channel, payload });
  }
}

const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  expect(await predicate()).toBe(true);
};

describe("Wave 2: PG18 LISTEN/NOTIFY 0-RTT snapshot invalidation and daily exposure rollups", () => {
  let db: TestDb;
  let app: Hono;
  let now = Date.now();
  const telemetry = new ConvertTelemetry();
  const snapshotCache = createTenantSnapshotCache<WorkspaceSnapshot>({
    ttlMs: 300_000,
    nowMs: () => now,
  });

  const makeTenant = async (shopId: string) =>
    (
      await provisionTenant(db.pool, {
        tenantKey: `shop:shopify:shopify:${shopId}`,
        host: "shopify",
        deployment: "shopify",
      })
    ).tenantId;

  beforeAll(async () => {
    db = await createTestDb(8);
    const hostPort = createInMemoryHostPort({
      catalog: [1, 4, 5, 6, 7, 3].map((n) => ({
        variantId: V(n),
        productId: P(n),
        title: `Story ${n}`,
        priceCents: 2000 + n,
        currencyCode: "USD",
        available: n !== 7,
      })),
    });
    app = createApp({
      pool: db.pool,
      hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
      resolveAdminSession: adminSessions,
      rateLimits: false,
      dedupeReplays: false,
      snapshotCache,
      telemetry,
      resolveStorefrontSession: (req: Request) => {
        const id = req.headers.get("x-test-store");
        return id ? { tenantId: id } : null;
      },
      quizDeps: createPgQuizDeps({ pool: db.pool, snapshotCache, telemetry }),
    });
  });

  afterAll(async () => db.drop());

  const makeQuiz = (key: string, rulesetKey: string, title = "Routine Quiz") => ({
    key,
    title,
    steps: [
      {
        key: "step1",
        type: "single_choice",
        prompt: "Step 1",
        nextStepKey: "step2",
        options: [
          { key: "a", label: "A", tags: ["goal:a"] },
          { key: "b", label: "B", tags: ["goal:b"] },
        ],
      },
      {
        key: "step2",
        type: "single_choice",
        prompt: "Step 2",
        nextStepKey: "step3",
        options: [
          { key: "c", label: "C", tags: ["goal:c"] },
          { key: "d", label: "D", tags: ["goal:d"] },
        ],
      },
      {
        key: "step3",
        type: "single_choice",
        prompt: "Step 3",
        options: [
          { key: "e", label: "E", tags: ["goal:e"] },
          { key: "f", label: "F", tags: ["goal:f"] },
        ],
      },
    ],
    rulesetKey,
    maxRecommendations: 2,
  });

  it("serves warm /v1/offers, /v1/promos, and /v1/quizzes with 0 PG queries while LISTEN is healthy and invalidates on PG NOTIFY", async () => {
    const id = await makeTenant("listen-live");
    const pilot = loadPilotProfile();
    await applyProfile(db.pool, id, pilot, { expectedVersion: 0, actor: "test" });
    const rulesetKey = (pilot.rulesets as { id: string }[])[0]!.id;
    await withTenantTransaction(db.pool, id, (client) =>
      client.query(
        "insert into convert.quizzes (workspace_id, key, definition_json) values ($1, $2, $3)",
        [id, "skin-quiz", JSON.stringify(makeQuiz("skin-quiz", rulesetKey, "Initial Quiz"))],
      ),
    );

    const listener = await startSnapshotInvalidationListener({
      pool: db.pool,
      cache: snapshotCache,
      safetyProbeTtlMs: 30_000,
      heartbeatIntervalMs: 0,
      telemetry,
    });
    const spy = spyPool(db.pool);
    try {
      expect(listener.isHealthy()).toBe(true);
      const headers = { "content-type": "application/json", "x-test-store": id };
      const offerBody = JSON.stringify({
        rulesetId: rulesetKey,
        context: { cart: { currencyCode: "USD", subtotalCents: 1000, lines: [] } },
      });

      // Cold request loads snapshot once.
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(spy.count(PROBE)).toBeGreaterThanOrEqual(1);
      spy.reset();

      // Warm offers, promos, and quiz evaluations run with ZERO PG queries!
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(
        (
          await app.request("/v1/promos", {
            method: "POST",
            headers,
            body: JSON.stringify({ kind: "promo_bar" }),
          })
        ).status,
      ).toBe(200);
      const evalRes = await app.request("/v1/quizzes/skin-quiz/evaluate", {
        method: "POST",
        headers,
        body: JSON.stringify({
          answers: {},
          context: { cart: { currencyCode: "USD", subtotalCents: 0, lines: [] } },
        }),
      });
      expect(evalRes.status).toBe(200);
      expect(spy.queries).toEqual([]);

      // Out-of-band quiz update pushes NOTIFY and invalidates the cache.
      const epochBefore = snapshotCache.epoch(id);
      await withTenantTransaction(db.pool, id, (client) =>
        client.query(
          "update convert.quizzes set enabled = false where workspace_id = $1 and key = $2",
          [id, "skin-quiz"],
        ),
      );
      await waitUntil(() => snapshotCache.epoch(id) > epochBefore);
      const disabledRes = await app.request("/v1/quizzes/skin-quiz", { headers });
      expect(disabledRes.status).toBe(404);

      // Out-of-band tenant pause pushes NOTIFY and immediately refuses subsequent requests and invalidates ActiveTenantCache.
      const activeCache = createActiveTenantCache({ snapshotCache });
      activeCache.markActive(id.toUpperCase());
      expect(activeCache.isKnownActive(id)).toBe(true);
      const pauseEpoch = snapshotCache.epoch(id.toUpperCase());
      await withTenantTransaction(db.pool, id, (client) =>
        client.query("update convert.tenants set status = 'paused' where workspace_id = $1", [id]),
      );
      await waitUntil(() => snapshotCache.epoch(id) > pauseEpoch);
      expect(activeCache.isKnownActive(id)).toBe(false);
      const pausedOffers = await app.request("/v1/offers", {
        method: "POST",
        headers,
        body: offerBody,
      });
      expect(pausedOffers.status).toBe(404);
    } finally {
      spy.restore();
      await listener.close();
    }
  });

  it("fails safe to 1-RTT linearizable probes on disconnect, preserves cached snapshots across blips, refreshes in-place on safety TTL expiry, and clears on malformed payloads", async () => {
    const id = await makeTenant("listen-failover");
    const pilot = loadPilotProfile();
    await applyProfile(db.pool, id, pilot, { expectedVersion: 0, actor: "test" });
    const rulesetKey = (pilot.rulesets as { id: string }[])[0]!.id;

    const clients: FakeListenClient[] = [];
    const listener = await startSnapshotInvalidationListener({
      cache: snapshotCache,
      createClient: () => {
        const client = new FakeListenClient();
        clients.push(client);
        return client;
      },
      safetyProbeTtlMs: 5_000,
      heartbeatIntervalMs: 0,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      telemetry,
    });
    const spy = spyPool(db.pool);
    const headers = { "content-type": "application/json", "x-test-store": id };
    const offerBody = JSON.stringify({
      rulesetId: rulesetKey,
      context: { cart: { currencyCode: "USD", subtotalCents: 1000, lines: [] } },
    });
    try {
      expect(listener.isHealthy()).toBe(true);
      expect(clients).toHaveLength(1);
      expect(clients[0]!.queries).toContain(`LISTEN ${SNAPSHOT_NOTIFY_CHANNEL}`);
      expect(clients[0]!.queries).toContain(`LISTEN ${SNAPSHOT_PING_CHANNEL}`);

      // Warm cache, then confirm 0-RTT hit (including uppercase UUID lookup normalization).
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(
        snapshotCache.getLatestIfFresh?.(id.toUpperCase(), 5_000, listener.generation()),
      ).toBeDefined();
      spy.reset();
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(spy.queries).toEqual([]);

      // Advance clock past safetyProbeTtlMs (5s) but under snapshot ttlMs (300s): runs 1 probe without reloading workspace!
      now += 6_000;
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(spy.count(PROBE)).toBe(1);
      expect(spy.count("from convert.blocks")).toBe(0);
      spy.reset();
      // Refreshed in place -> next call is 0-RTT again!
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(spy.queries).toEqual([]);

      // Malformed NOTIFY payload clears cache fail-safely.
      clients[0]!.notify("not-a-uuid");
      expect(snapshotCache.stats().size).toBe(0);
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      spy.reset();

      // Disconnect drops health immediately, records fail-open, and falls back to 1-RTT probe WITHOUT full reload stampede.
      clients[0]!.drop();
      expect(listener.isHealthy()).toBe(false);
      expect(snapshotCache.stats().size).toBeGreaterThan(0);
      expect(
        telemetry
          .snapshot()
          .failOpenCounters.some(
            (c) => c.component === "snapshot_listen" && c.reason === "disconnected",
          ),
      ).toBe(true);
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(spy.count(PROBE)).toBe(1);
      expect(spy.count("from convert.blocks")).toBe(0);

      // Reconnect restores health; first request validates once under new generation, then resumes 0-RTT hits.
      await waitUntil(() => listener.isHealthy() && clients.length >= 2);
      spy.reset();
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(spy.count(PROBE)).toBe(1);
      expect(spy.count("from convert.blocks")).toBe(0);
      spy.reset();
      expect(
        (await app.request("/v1/offers", { method: "POST", headers, body: offerBody })).status,
      ).toBe(200);
      expect(spy.queries).toEqual([]);
    } finally {
      spy.restore();
      await listener.close();
    }
  });

  it("refuses to report healthy behind transaction pooling (unanswered ping), handles connect/heartbeat failures, and destroys hung sockets on close", async () => {
    const localTel = new ConvertTelemetry();
    const localCache = createTenantSnapshotCache<WorkspaceSnapshot>({ ttlMs: 60_000 });
    const clients: FakeListenClient[] = [];

    // 1. Simulate PgBouncer transaction pooling: LISTEN and SELECT 1 succeed, but ping notifications never arrive.
    const pooledListener = await startSnapshotInvalidationListener({
      cache: localCache,
      createClient: () => {
        const c = new FakeListenClient();
        clients.push(c);
        return c;
      },
      sendPing: async () => {
        // Deliberately never deliver the ping nonce back to the listener.
      },
      pingTimeoutMs: 40,
      heartbeatIntervalMs: 0,
      reconnectBaseMs: 500,
      telemetry: localTel,
    });
    try {
      expect(pooledListener.isHealthy()).toBe(false);
      expect(
        localTel
          .snapshot()
          .failOpenCounters.some(
            (c) => c.component === "snapshot_listen" && c.reason === "ping_timeout",
          ),
      ).toBe(true);
    } finally {
      await pooledListener.close();
    }

    // 2. Connect failure retries until healthy, heartbeat failure triggers disconnect + reconnect, and hung end() destroys socket.
    let attempt = 0;
    const hbClients: FakeListenClient[] = [];
    const hbTel = new ConvertTelemetry();
    const hbListener = await startSnapshotInvalidationListener({
      cache: localCache,
      createClient: () => {
        attempt += 1;
        const c = new FakeListenClient();
        if (attempt === 1) c.failConnect = true;
        if (attempt === 2) c.failHeartbeat = true;
        if (attempt === 3) c.hangEnd = true;
        hbClients.push(c);
        return c;
      },
      heartbeatIntervalMs: 30,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      closeTimeoutMs: 40,
      telemetry: hbTel,
    });
    try {
      expect(hbListener.isHealthy()).toBe(false);
      expect(
        hbTel
          .snapshot()
          .failOpenCounters.some(
            (c) => c.component === "snapshot_listen" && c.reason === "connect_failed",
          ),
      ).toBe(true);
      await waitUntil(() => hbClients.length >= 3 && hbListener.isHealthy());
      expect(
        hbTel
          .snapshot()
          .failOpenCounters.some(
            (c) => c.component === "snapshot_listen" && c.reason === "heartbeat_failed",
          ),
      ).toBe(true);
    } finally {
      await hbListener.close();
    }
    expect(hbClients[2]!.destroyed).toBe(true);

    // 3. Stalled sendPing (never settles) times out cleanly on startup without unhandled rejection, and losing
    //    ping delivery AFTER becoming healthy drops health via heartbeat_timeout and recovers on reconnect.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const stallTel = new ConvertTelemetry();
      const stalled = await startSnapshotInvalidationListener({
        cache: localCache,
        createClient: () => new FakeListenClient(),
        sendPing: () => new Promise(() => {}),
        pingTimeoutMs: 35,
        heartbeatIntervalMs: 0,
        reconnectBaseMs: 500,
        telemetry: stallTel,
      });
      try {
        expect(stalled.isHealthy()).toBe(false);
        expect(
          stallTel
            .snapshot()
            .failOpenCounters.some(
              (c) => c.component === "snapshot_listen" && c.reason === "ping_timeout",
            ),
        ).toBe(true);
      } finally {
        await stalled.close();
      }

      let deliverPing = true;
      const dropClients: FakeListenClient[] = [];
      const dropTel = new ConvertTelemetry();
      const postHealthyDrop = await startSnapshotInvalidationListener({
        cache: localCache,
        createClient: () => {
          const c = new FakeListenClient();
          dropClients.push(c);
          return c;
        },
        sendPing: async (channel, payload) => {
          if (deliverPing) {
            dropClients.at(-1)?.notify(payload, channel);
          }
        },
        pingTimeoutMs: 35,
        heartbeatIntervalMs: 30,
        reconnectBaseMs: 25,
        reconnectMaxMs: 50,
        telemetry: dropTel,
      });
      try {
        expect(postHealthyDrop.isHealthy()).toBe(true);
        // Simulate transaction pooler dropping LISTEN registration after startup succeeded.
        deliverPing = false;
        await waitUntil(() => !postHealthyDrop.isHealthy());
        expect(
          dropTel
            .snapshot()
            .failOpenCounters.some(
              (c) => c.component === "snapshot_listen" && c.reason === "heartbeat_timeout",
            ),
        ).toBe(true);
        // Delivery restored -> reconnect self-check passes and health returns cleanly.
        deliverPing = true;
        await waitUntil(() => postHealthyDrop.isHealthy());
      } finally {
        await postHealthyDrop.close();
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("matches raw experiment_exposures bit-for-bit in loadAnalyticsOverview across exact microsecond UTC boundaries, mixed currencies, unverified units, and redactions", async () => {
    const id = await makeTenant("rollup-parity");
    // Run the 30-day exact microsecond boundary check inside ONE transaction so now() is identical between INSERT and SELECT.
    await withTenantTransaction(db.pool, id, async (client) => {
      await client.query(
        `insert into convert.experiments (workspace_id, key, name, surface, slot, status, variants_json)
         values ($1, 'exp_bound', 'Boundary', 'checkout', 'top', 'running',
                 '[{"variantKey":"a","weight":50,"isHoldout":true},{"variantKey":"b","weight":50}]')`,
        [id],
      );
      await client.query(
        `with b as (
           select now() - interval '30 days' as cutoff,
                  ((((now() - interval '30 days') at time zone 'utc')::date + 1)::timestamp at time zone 'utc') as next_day
         )
         insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, order_id, slot, currency_code,
            converted_at, attributed_revenue_cents, attributed_currency_code, monetary_unit_verified, exposed_at)
         select $1, v.exp, v.variant, v.sub, v.ord, 'top', v.ccy, v.conv, v.rev, v.accy, v.ver, v.ts
         from b cross join lateral (values
           ('exp_bound', 'a', 'before_cutoff_1us', 'o1', 'USD', now(), 5000::bigint, 'USD', true, b.cutoff - interval '1 microsecond'),
           ('exp_bound', 'a', 'exact_cutoff', 'o1b', 'USD', now(), 700::bigint, 'USD', true, b.cutoff),
           ('exp_bound', 'a', 'after_cutoff_1us', 'o2', 'USD', now(), 1200::bigint, 'USD', true, b.cutoff + interval '1 microsecond'),
           ('exp_bound', 'b', 'before_midnight_1us', 'o3', 'USD', now(), 2400::bigint, 'USD', true, b.next_day - interval '1 microsecond'),
           ('exp_bound', 'b', 'at_midnight', 'o4', 'USD', now(), 3600::bigint, 'USD', true, b.next_day),
           ('exp_bound', 'b', 'after_midnight_1us', 'o5', 'USD', now(), 4800::bigint, 'CAD', true, b.next_day + interval '1 microsecond'),
           ('exp_bound', 'a', 'unverified', 'o6', 'USD', now(), 900::bigint, 'USD', false, now() - interval '2 days'),
           ('exp_bound', 'a', 'null_ccy', null, null, null, null::bigint, null, true, now() - interval '1 day'),
           ('exp_bound', 'b', 'today', 'o7', 'USD', now(), 1500::bigint, 'USD', true, now() - interval '1 minute')
         ) as v(exp, variant, sub, ord, ccy, conv, rev, accy, ver, ts)`,
        [id],
      );
      // Same transaction: exact_cutoff (700) + after_cutoff_1us (1200) must be included, before_cutoff_1us (5000) excluded!
      const exact30 = await loadAnalyticsOverview(client, { tenantId: id, days: 30 });
      const armA = exact30.counts.find((c) => c.variant_key === "a");
      expect(armA).toMatchObject({ exposures: 4, orders: 3, revenue: 1900, mixed_currency: true });
    });

    for (const days of [1, 7, 30, 365]) {
      const { hybrid, raw } = await withTenantTransaction(db.pool, id, async (client) => {
        const overview = await loadAnalyticsOverview(client, { tenantId: id, days });
        const rawRes = await client.query(
          `with arms as materialized (
             select experiment_key, variant_key, currency_code,
                    case when converted_at is not null
                         then coalesce(attributed_currency_code, currency_code) end as conversion_currency,
                    case when converted_at is not null then monetary_unit_verified else true end as unit_verified,
                    count(*) as exposures, count(converted_at) as orders,
                    sum(attributed_revenue_cents) filter (where converted_at is not null) as revenue,
                    sum(attributed_revenue_cents::numeric * attributed_revenue_cents)
                      filter (where converted_at is not null) as squares
             from convert.experiment_exposures
             where workspace_id = $1 and exposed_at >= now() - make_interval(days => $2)
             group by experiment_key, variant_key, currency_code, 4, 5
           ), reporting as (
             select coalesce((
               select currency_code from arms where currency_code is not null
               group by currency_code order by sum(exposures) desc, currency_code limit 1
             ), 'USD') as code
           )
           select experiment_key, variant_key, code as "currencyCode",
                  sum(exposures)::int as exposures, sum(orders)::int as orders,
                  coalesce(sum(revenue) filter (where conversion_currency = code and unit_verified), 0)::float8 as revenue,
                  coalesce(sum(squares) filter (where conversion_currency = code and unit_verified), 0)::float8 as squares,
                  bool_or(orders > 0 and (not unit_verified or conversion_currency is null or conversion_currency <> code)) as mixed_currency
           from arms cross join reporting
           group by experiment_key, variant_key, code
           order by experiment_key, variant_key`,
          [id, days],
        );
        const sortedHybrid = [...overview.counts].toSorted(
          (a, b) =>
            a.experiment_key.localeCompare(b.experiment_key) ||
            a.variant_key.localeCompare(b.variant_key),
        );
        return { hybrid: sortedHybrid, raw: rawRes.rows };
      });
      expect(hybrid, `days=${days}`).toEqual(raw);
    }

    // After customer redaction, hybrid still matches raw identically.
    await withTenantTransaction(db.pool, id, (client) =>
      client.query("select convert.redact_customer_orders($1, $2::text[])", [id, ["o4", "o5"]]),
    );
    const after = await withTenantTransaction(db.pool, id, (client) =>
      loadAnalyticsOverview(client, { tenantId: id, days: 30 }),
    );
    const variantB = after.counts.find((c) => c.variant_key === "b");
    expect(variantB).toMatchObject({
      exposures: 2,
      orders: 2,
      revenue: 3900,
      mixed_currency: false,
    });
  });

  it("parses CONVERT_SNAPSHOT_LISTEN_ENABLED / CONVERT_SNAPSHOT_PROBE_TTL_MS and boots/drains cleanly", async () => {
    const baseEnv = {
      DATABASE_URL: db.connectionString,
      CONVERT_SUBJECT_HASH_KEY: "k".repeat(32),
      CONVERT_PROVIDER_SECRET: "p".repeat(32),
      CONVERT_ADMIN_TOKEN: "a".repeat(32),
      CONVERT_ADMIN_TENANT_IDS: "all",
      CONVERT_STOREFRONT_SESSION_SECRET: SESSION_SECRET,
      CONVERT_ENABLE_QUIZZES: "true",
      HOST: "127.0.0.1",
      PORT: "0",
    };
    const defaults = parseRuntimeEnv(baseEnv);
    expect(defaults.snapshotListenEnabled).toBe(false);
    expect(defaults.snapshotListenDatabaseUrl).toBeUndefined();
    expect(defaults.snapshotProbeTtlMs).toBe(30_000);
    expect(summarizeRuntimeConfig(defaults).snapshotListenDirectUrlConfigured).toBe(false);

    const enabled = parseRuntimeEnv({
      ...baseEnv,
      CONVERT_SNAPSHOT_LISTEN_ENABLED: "true",
      CONVERT_SNAPSHOT_LISTEN_DATABASE_URL: db.connectionString,
      CONVERT_SNAPSHOT_PROBE_TTL_MS: "15000",
    });
    expect(enabled.snapshotListenEnabled).toBe(true);
    expect(enabled.snapshotListenDatabaseUrl).toBe(db.connectionString);
    expect(enabled.snapshotProbeTtlMs).toBe(15_000);
    expect(summarizeRuntimeConfig(enabled).snapshotListenDirectUrlConfigured).toBe(true);
    expect(JSON.stringify(summarizeRuntimeConfig(enabled))).not.toContain(db.connectionString);

    expect(() =>
      parseRuntimeEnv({
        ...baseEnv,
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://user:pass@db.example.com/convert?sslmode=require",
        CONVERT_SNAPSHOT_LISTEN_DATABASE_URL:
          "postgresql://user:pass@db-direct.example.com/convert",
      }),
    ).toThrow(/CONVERT_SNAPSHOT_LISTEN_DATABASE_URL requires sslmode/);

    expect(() => parseRuntimeEnv({ ...baseEnv, CONVERT_SNAPSHOT_LISTEN_ENABLED: "yes" })).toThrow(
      /CONVERT_SNAPSHOT_LISTEN_ENABLED/,
    );
    expect(() => parseRuntimeEnv({ ...baseEnv, CONVERT_SNAPSHOT_PROBE_TTL_MS: "500" })).toThrow(
      /CONVERT_SNAPSHOT_PROBE_TTL_MS/,
    );

    const booted = await bootConvertApiServer({
      ...baseEnv,
      CONVERT_SNAPSHOT_LISTEN_ENABLED: "true",
      CONVERT_SNAPSHOT_LISTEN_DATABASE_URL: db.connectionString,
      CONVERT_SNAPSHOT_PROBE_TTL_MS: "15000",
    });
    try {
      const id = await makeTenant("boot-listen");
      const token = signStorefrontSessionToken(new Secret(SESSION_SECRET), { tenantId: id });
      const res = await fetch(`http://127.0.0.1:${booted.server.port}/v1/promos`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ kind: "promo_bar" }),
      });
      expect(res.status).toBe(200);
    } finally {
      await booted.close();
    }
  });
});
