import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyConfigV1,
  applyProfile,
  diffConfigV1,
  exportConfigV1,
  exportProfile,
  promoteExperimentWinner,
} from "@archwayai/convert-config";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import {
  createMemoryDeliveryLog,
  createMemoryReplayLedger,
  Secret,
  tenantKeyToString,
  uninstallApp,
  type InstallGrant,
  type ShopDomain,
  type WebhookReceiver,
} from "@archwayai/host-kit";
import {
  createFakeBrowser,
  createFakeWorld,
  customersDataRequestPayload,
  customersRedactPayload,
  shopRedactPayload,
  type FakeWorld,
} from "@archwayai/host-kit/testing";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import {
  ensureWorkflowSchema,
  registerConvertWorkflows,
  startRebuildCopurchaseMatrix,
} from "../src/workflows.ts";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  CONVERT_APP,
  createConvertCustomerRedactHandler,
  createConvertOAuthHandler,
  customerRedactOrderKeys,
  createNoPiiPrivacyHandlers,
  createConvertWebhookBridge,
  SHOP_REDACT_TABLES,
  type ConvertDataRequestRecord,
  type ShopLifecycleOutcome,
} from "../src/oauth-and-privacy.ts";
import { rebuildCopurchaseMatrix } from "../src/copurchase.ts";
import { createInMemoryHostPort } from "../src/testing.ts";
import { loadPilotProfile } from "./support/pg.ts";

const SUBJECT_KEY = new Secret("subject-hash-key-for-tests-0123456789");
const CONSUMER_TABLES = [...SHOP_REDACT_TABLES, "order_receipts"] as const;

interface Harness {
  readonly world: FakeWorld;
  readonly receiver: WebhookReceiver;
  readonly tenantIds: Map<string, string>;
  readonly dataRequests: ConvertDataRequestRecord[];
  readonly redacts: string[];
  /** The `ordersToRedact` each `onCustomerRedact` call received. */
  readonly redactedOrders: (readonly string[])[];
  readonly outcomes: ShopLifecycleOutcome[];
  readonly refused: string[];
  /** Installs through Convert's OAuth handler, which also gives the shop its Convert tenant. */
  install(index: number, withProfile: boolean): Promise<{ grant: InstallGrant; tenantId: string }>;
  /** The shop owner removes the app on the host. */
  uninstall(index: number): Promise<void>;
}

function oauthHandler(
  db: TestDb,
  world: FakeWorld,
  tenantIds: Map<string, string>,
  grants: Map<string, InstallGrant> = new Map(),
) {
  return createConvertOAuthHandler({
    pool: db.pool,
    oauth: world.oauth,
    apiVersion: "2026-10",
    sessionId: () => "session-1",
    priorState: () => Promise.resolve("absent"),
    resolveTenantId: (key) => Promise.resolve(tenantIds.get(tenantKeyToString(key))),
    onInstalled: ({ tenantId, grant }) => {
      // The host can identify the shop even if Convert fails to index the installed tenant.
      grants.set(grant.shop, grant);
      tenantIds.set(tenantKeyToString(grant.tenant), tenantId);
      return Promise.resolve();
    },
  });
}

async function runInstall(
  oauth: ReturnType<typeof oauthHandler>,
  world: FakeWorld,
  index: number,
): Promise<Response> {
  const browser = createFakeBrowser();
  const started = await oauth.start(
    browser.request(`https://app.example/oauth/start?shop=${world.shop(index)}`),
  );
  expect(started.status).toBe(302);
  expect(started.headers.get("cache-control")).toBe("private, no-store");
  browser.receive(started.headers.getSetCookie());
  const { callbackUrl } = world.fake.consent(started.headers.get("location") ?? "");
  return oauth.callback(browser.request(callbackUrl));
}

interface RedactionApproval {
  tenantId: string;
  grantId: string;
}

function harness(
  db: TestDb,
  world: FakeWorld,
  options: {
    handlePrivacy?: boolean;
    shopRedactionApproval?: () => Promise<RedactionApproval | undefined>;
    now?: () => Date;
  } = {},
): Harness {
  const { handlePrivacy = true } = options;
  const tenantIds = new Map<string, string>();
  const dataRequests: ConvertDataRequestRecord[] = [];
  const redacts: string[] = [];
  const redactedOrders: (readonly string[])[] = [];
  const outcomes: ShopLifecycleOutcome[] = [];
  const refused: string[] = [];
  const grants = new Map<string, InstallGrant>();
  const oauth = oauthHandler(db, world, tenantIds, grants);
  const receiver = createConvertWebhookBridge({
    pool: db.pool,
    host: world.host,
    tenants: ({ shop }) => Promise.resolve(grants.get(shop)?.tenant),
    deliveries: createMemoryDeliveryLog(),
    replays: createMemoryReplayLedger(),
    custody: world.custody,
    shopRedactionApproval: options.shopRedactionApproval,
    hostPort: createInMemoryHostPort(),
    subjectHashKey: SUBJECT_KEY,
    resolveTenantId: (key) => Promise.resolve(tenantIds.get(tenantKeyToString(key))),
    onLifecycleRefused: (event) => {
      refused.push(event.reason);
      return Promise.resolve();
    },
    onDataRequest: !handlePrivacy
      ? undefined
      : (record) => {
          dataRequests.push(record);
          return Promise.resolve();
        },
    onCustomerRedact: !handlePrivacy
      ? undefined
      : (request) => {
          redacts.push(request.customerId);
          if (request.kind === "customer_redact") redactedOrders.push(request.ordersToRedact);
          return Promise.resolve();
        },
    onShopLifecycleHandled: (_event, outcome) => {
      outcomes.push(outcome);
      return Promise.resolve();
    },
    now: options.now,
  });
  return {
    world,
    receiver,
    tenantIds,
    dataRequests,
    redacts,
    redactedOrders,
    outcomes,
    refused,
    async install(index, withProfile) {
      const done = await runInstall(oauth, world, index);
      expect(done.status).toBe(200);
      const grant = grants.get(world.shop(index));
      const tenantId = grant && tenantIds.get(tenantKeyToString(grant.tenant));
      if (!grant || !tenantId) throw new Error("install did not register a tenant");
      expect(oauth.installedTenantId?.(done)).toBe(tenantId);
      if (withProfile) {
        const profile = loadPilotProfile();
        profile.host = {
          adapter: grant.tenant.host,
          deployment: grant.tenant.deployment,
          shopDomain: grant.shop,
          ...(grant.tenant.kind === "shop"
            ? { shopId: grant.tenant.shopId }
            : { clientId: grant.tenant.clientId }),
        };
        await applyProfile(db.pool, tenantId, profile, {
          expectedVersion: 0,
          actor: "test-operator",
        });
      }
      return { grant, tenantId };
    },
    async uninstall(index) {
      const grant = grants.get(world.shop(index));
      const token = grant && (await world.custody.get({ tenant: grant.tenant, app: CONVERT_APP }));
      if (!token) throw new Error("nothing is installed on this shop");
      const gone = await uninstallApp(world.host, world.shop(index), token.accessToken);
      if (!gone.ok) throw new Error("the host refused the uninstall");
    },
  };
}

const deliver = (h: Harness, shop: ShopDomain, topic: string, body: unknown) => {
  const signed = h.world.fake.sign(shop, topic, body);
  return h.receiver.receive({ rawBody: signed.body, headers: signed.headers });
};

const ORDER = (id: number) => ({
  admin_graphql_api_id: `gid://shopify/Order/${id}`,
  subtotal_price: "20.00",
  currency: "USD",
  created_at: "2026-12-16T10:00:00Z",
  line_items: [
    { product_id: 1, variant_id: 11, quantity: 1 },
    { product_id: 2, variant_id: 22, quantity: 1 },
  ],
});

async function counts(db: TestDb, tenantId: string): Promise<Record<string, number>> {
  return withTenantTransaction(db.pool, tenantId, async (client) => {
    const out: Record<string, number> = {};
    for (const table of CONSUMER_TABLES) {
      const res = await client.query<{ n: number }>(
        `select count(*)::int as n from convert.${table}`,
      );
      out[table] = res.rows[0]?.n ?? 0;
    }
    return out;
  });
}

async function redactionAudit(
  db: TestDb,
  tenantId: string,
  kind: "shop" | "customer" = "shop",
): Promise<number[]> {
  return withTenantTransaction(db.pool, tenantId, async (client) => {
    const res = await client.query<{ deleted_receipt_count: number }>(
      `select deleted_receipt_count from convert.gdpr_redaction_audit
        where redaction_kind = $1 order by redacted_at`,
      [kind],
    );
    return res.rows.map((r) => r.deleted_receipt_count);
  });
}

async function seedConfigReceipt(db: TestDb, tenantId: string): Promise<void> {
  await db.pool.query(
    `insert into convert.config_apply_receipts
       (workspace_id, idempotency_key, request_hash, plan_hash, before_revision, after_revision, actor, receipt_json)
     values ($1, 'apply-1', repeat('a', 64), 'sha256:' || repeat('b', 64), 'cfg_0000000000000000',
             'cfg_0000000000000001', 'operator@example.com', '{"shopDomain":"shop.example"}')`,
    [tenantId],
  );
}

async function tenantRecord(db: TestDb, tenantId: string) {
  const res = await db.pool.query<{
    display_name: string;
    shop_id: string | null;
    config_digest: string | null;
    tenant_key: string;
    receipts: number;
  }>(
    `select display_name, shop_id, config_digest, tenant_key,
            (select count(*)::int from convert.config_apply_receipts r where r.workspace_id = t.workspace_id) as receipts
       from convert.tenants t where workspace_id = $1`,
    [tenantId],
  );
  return res.rows[0];
}

async function tenantState(db: TestDb, tenantId: string) {
  return withTenantTransaction(db.pool, tenantId, async (client) => {
    const tenant = await client.query<{ status: string }>(
      "select status from convert.tenants where workspace_id = $1",
      [tenantId],
    );
    const connection = await client.query<{ status: string; uninstalled_at: Date | null }>(
      "select status, uninstalled_at from convert.host_connections where workspace_id = $1",
      [tenantId],
    );
    return { status: tenant.rows[0]?.status, connections: connection.rows };
  });
}

const TENANT_LOCK = "hashtextextended('convert.post_purchase_tenant:' || $1::uuid::text, 0)";

/** `db` whose pooled clients call `before` with each statement's text, on the same open transaction, before it runs. */
function hookedDb(
  db: TestDb,
  before: (client: pg.PoolClient, text: string) => Promise<void>,
): TestDb {
  const bound = (target: object, property: string | symbol): unknown => {
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const pool = new Proxy(db.pool, {
    get: (target, property) =>
      property !== "connect"
        ? bound(target, property)
        : async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get: (inner, name) =>
                name !== "query"
                  ? bound(inner, name)
                  : async (text: string, values?: unknown[]) => {
                      await before(inner, text);
                      return inner.query(text, values);
                    },
            });
          },
  });
  return { ...db, pool };
}

/** Waits until `sessions` sessions of this database are blocked on a lock. */
async function untilBlocked(db: TestDb, sessions: number): Promise<void> {
  for (let waited = 0; ; waited += 20) {
    const blocked = await db.pool.query(
      `select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (blocked.rowCount === sessions) return;
    if (waited > 4_000) throw new Error(`expected ${sessions} blocked, saw ${blocked.rowCount}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function seedPurchases(db: TestDb, tenantId: string, count: number): Promise<void> {
  await db.pool.query(
    `insert into convert.post_purchase_funnel_state
       (workspace_id, reference_id, funnel_key, current_step_key, step_started_at)
     select $1, 'ref-' || n, 'recommend', 'upsell', now() from generate_series(1, $2::int) n`,
    [tenantId, count],
  );
  await db.pool.query(
    `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
     select $1, 'ref-' || n, 'recommend', 'upsell' from generate_series(1, $2::int) n`,
    [tenantId, count],
  );
}

describe("Convert host-kit webhook bridge", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb(6);
  });
  afterAll(async () => {
    await db.drop();
  });

  it.each(["shopify", "commerce"] as const)(
    "consumes orders/create and answers privacy requests without touching data (%s)",
    async (kind) => {
      const h = harness(db, createFakeWorld(kind));
      const { grant, tenantId } = await h.install(0, false);

      expect((await deliver(h, grant.shop, "orders/create", ORDER(555))).outcome).toBe("processed");
      const before = await counts(db, tenantId);
      expect(before["order_receipts"]).toBe(1);

      const shop = { shopId: String(h.world.fake.shops[0]?.shopId), shopDomain: grant.shop };
      const redact = await deliver(
        h,
        grant.shop,
        "customers/redact",
        customersRedactPayload(shop, "9001"),
      );
      expect(redact).toMatchObject({ status: 200, outcome: "processed" });
      expect(h.redacts).toEqual(["9001"]);

      const request = await deliver(
        h,
        grant.shop,
        "customers/data_request",
        customersDataRequestPayload(shop, "9001"),
      );
      expect(request).toMatchObject({ status: 200, outcome: "processed" });
      expect(h.dataRequests).toHaveLength(1);
      expect(h.dataRequests[0]).toMatchObject({
        customerId: "9001",
        kind: "customer_data_request",
      });
      expect(h.dataRequests[0]).not.toHaveProperty("piiHeld");

      expect(await counts(db, tenantId)).toEqual(before);
    },
  );

  it("applies a signed uninstall after the tenant index failed to persist", async () => {
    const h = harness(db, createFakeWorld("shopify"));
    const index = vi.spyOn(h.tenantIds, "set").mockImplementationOnce(() => {
      throw new Error("index unavailable");
    });
    await expect(h.install(0, false)).rejects.toThrow("index unavailable");
    const tenantId = index.mock.calls[0]![1];
    expect(h.tenantIds.size).toBe(0);
    expect((await tenantState(db, tenantId)).status).toBe("active");
    await h.uninstall(0);
    const shop = h.world.shop(0);
    const body = { id: 1, name: "shop", domain: shop, myshopify_domain: shop };
    expect((await deliver(h, shop, "app/uninstalled", body)).status).toBe(200);
    expect(h.outcomes).toEqual([{ kind: "applied" }]);
    expect(await tenantState(db, tenantId)).toMatchObject({
      status: "uninstalled",
      connections: [{ status: "disconnected" }],
    });
  });

  it.each(["disconnect", "receipt-free redact"] as const)(
    "reactivates the original tenant after a %s",
    async (scenario) => {
      let approval: RedactionApproval | undefined;
      const h = harness(db, createFakeWorld("shopify"), {
        shopRedactionApproval: async () => approval,
      });
      const { grant, tenantId } = await h.install(0, false);
      const shop = grant.shop;
      if (scenario === "disconnect") {
        expect((await deliver(h, shop, "orders/create", ORDER(575))).status).toBe(200);
        expect((await counts(db, tenantId))["order_receipts"]).toBe(1);
        await h.uninstall(0);
        const body = { id: 1, name: "shop", domain: shop, myshopify_domain: shop };
        expect((await deliver(h, shop, "app/uninstalled", body)).status).toBe(200);
      } else {
        const held = await h.world.custody.get({ tenant: grant.tenant, app: CONVERT_APP });
        approval = { tenantId, grantId: held!.grantId };
        await h.uninstall(0);
        const body = shopRedactPayload({
          shopId: String(h.world.fake.shops[0]!.shopId),
          shopDomain: shop,
        });
        expect((await deliver(h, shop, "shop/redact", body)).status).toBe(200);
        expect((await tenantState(db, tenantId)).connections).toHaveLength(0);
      }
      expect((await tenantState(db, tenantId)).status).toBe("uninstalled");
      expect((await h.install(0, false)).tenantId).toBe(tenantId);
      expect((await tenantState(db, tenantId)).status).toBe("active");
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "app/uninstalled marks the tenant and connection uninstalled, idempotently (%s)",
    async (kind) => {
      const h = harness(db, createFakeWorld(kind));
      const { grant, tenantId } = await h.install(0, true);
      await h.uninstall(0);

      const body = { id: 1, name: "shop", domain: grant.shop, myshopify_domain: grant.shop };
      const first = await deliver(h, grant.shop, "app/uninstalled", body);
      expect(first).toMatchObject({ status: 200 });
      const state = await tenantState(db, tenantId);
      expect(state.status).toBe("uninstalled");
      expect(state.connections).toHaveLength(1);
      expect(state.connections[0]?.status).toBe("disconnected");
      const stamped = state.connections[0]?.uninstalled_at;
      expect(stamped).toBeInstanceOf(Date);

      const again = await deliver(h, grant.shop, "app/uninstalled", body);
      expect(again.status).toBe(200);
      const repeat = await tenantState(db, tenantId);
      expect(repeat.status).toBe("uninstalled");
      expect(repeat.connections[0]?.uninstalled_at).toEqual(stamped);
      // Uninstall alone keeps the shop's configuration for a reinstall.
      expect((await counts(db, tenantId))["blocks"]).toBeGreaterThan(0);
      expect(h.outcomes.every((o) => o.kind === "applied")).toBe(true);
      const late = await deliver(h, grant.shop, "orders/create", ORDER(678));
      expect(late).toMatchObject({ status: 500, outcome: "handler_failed" });
      expect((await counts(db, tenantId))["order_receipts"]).toBe(0);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "shop/redact purges only the target tenant under FORCE RLS (%s)",
    async (kind) => {
      let approval: RedactionApproval | undefined;
      const h = harness(db, createFakeWorld(kind, { shops: 2 }), {
        shopRedactionApproval: async () => approval,
      });
      const a = await h.install(0, kind === "shopify");
      const token = await h.world.custody.get({ tenant: a.grant.tenant, app: CONVERT_APP });
      if (!token) throw new Error("missing fixture grant");
      approval = { tenantId: a.tenantId, grantId: token.grantId };
      const b = await h.install(1, kind === "shopify");
      for (const [shop, id] of [
        [a.grant.shop, 700],
        [b.grant.shop, 800],
      ] as const) {
        expect((await deliver(h, shop, "orders/create", ORDER(id))).outcome).toBe("processed");
      }
      for (const tenantId of [a.tenantId, b.tenantId]) {
        await withTenantTransaction(db.pool, tenantId, (client) =>
          client.query(
            `insert into convert.post_purchase_funnel_state
               (workspace_id, reference_id, funnel_key, current_step_key, step_started_at)
             values ($1, 'ref-redact', 'recommend', 'upsell', now())`,
            [tenantId],
          ),
        );
      }
      const bBefore = await counts(db, b.tenantId);
      const aBefore = await counts(db, a.tenantId);
      expect(aBefore["post_purchase_funnel_state"]).toBe(1);
      expect(bBefore["post_purchase_funnel_state"]).toBe(1);
      expect(aBefore["copurchase_edges"]).toBeGreaterThan(0);
      expect(bBefore["copurchase_edges"]).toBeGreaterThan(0);
      expect(aBefore["tenant_order_counters"]).toBe(1);
      expect(bBefore["tenant_order_counters"]).toBe(1);
      if (kind === "shopify") {
        expect(aBefore["blocks"]).toBeGreaterThan(0);
        expect(aBefore["experiments"]).toBeGreaterThan(0);
      }

      await withTenantTransaction(db.pool, a.tenantId, async (client) => {
        expect(await rebuildCopurchaseMatrix(client, a.tenantId)).toBeGreaterThan(0);
        // A concurrent redaction must wait until the rebuild commits.
        await expect(
          withTenantTransaction(db.pool, a.tenantId, (other) =>
            other.query("select 1 from convert.tenants for no key update nowait"),
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      });
      await ensureWorkflowSchema(db.pool);
      const runner = new PostgresWorkflowRunner({ sql: db.pool });
      registerConvertWorkflows(runner, {
        pool: db.pool,
        surveyExportSink: async () => {
          throw new Error("unused");
        },
      });
      const queued = await startRebuildCopurchaseMatrix(runner, {
        tenantId: a.tenantId,
        requestedOn: "2026-12-17",
      });
      const bQueued = await startRebuildCopurchaseMatrix(runner, {
        tenantId: b.tenantId,
        requestedOn: "2026-12-17",
      });
      for (const tenantId of [a.tenantId, b.tenantId]) {
        await seedConfigReceipt(db, tenantId);
        await db.pool.query(
          "update convert.tenants set display_name = 'Merchant Name' where workspace_id = $1",
          [tenantId],
        );
      }
      const bRecord = await tenantRecord(db, b.tenantId);
      const aKey = (await tenantRecord(db, a.tenantId))!.tenant_key;
      await h.uninstall(0);
      const redact = await deliver(
        h,
        a.grant.shop,
        "shop/redact",
        shopRedactPayload({
          shopId: String(h.world.fake.shops[0]?.shopId),
          shopDomain: a.grant.shop,
        }),
      );
      expect(redact).toMatchObject({ status: 200, outcome: "processed" });

      // The purge removes the tenant's queued runs with their steps and signals, and its config apply receipts.
      expect(await runner.getRun(queued.runId)).toBeNull();
      expect(await tenantRecord(db, a.tenantId)).toEqual({
        display_name: "",
        shop_id: null,
        config_digest: null,
        tenant_key: aKey,
        receipts: 0,
      });
      expect(await tenantRecord(db, b.tenantId)).toEqual(bRecord);
      await runner.runUntilIdle("test-worker");
      expect(await runner.getRun(bQueued.runId)).toMatchObject({ status: "completed" });
      const aAfter = await counts(db, a.tenantId);
      for (const table of SHOP_REDACT_TABLES) expect(aAfter[table]).toBe(0);
      expect(aAfter["tenant_order_counters"]).toBe(0);
      expect((await tenantState(db, a.tenantId)).status).toBe("uninstalled");
      // The audited SECURITY DEFINER redaction hard-deletes the append-only receipts.
      expect(aAfter["order_receipts"]).toBe(0);
      expect(h.outcomes.at(-1)).toEqual({ kind: "applied" });
      expect(await redactionAudit(db, a.tenantId)).toEqual([1]);

      expect(await counts(db, b.tenantId)).toEqual(bBefore);
      expect((await tenantState(db, b.tenantId)).status).toBe("active");

      // A repeated delivery of the same redact is idempotent and leaves the other tenant untouched.
      const repeat = await deliver(
        h,
        a.grant.shop,
        "shop/redact",
        shopRedactPayload({
          shopId: String(h.world.fake.shops[0]?.shopId),
          shopDomain: a.grant.shop,
        }),
      );
      expect(repeat).toMatchObject({ status: 200, outcome: "processed" });
      // The retry finds nothing left to delete: no receipts, and one more audit row recording zero deletions.
      expect((await counts(db, a.tenantId))["order_receipts"]).toBe(0);
      expect(await redactionAudit(db, a.tenantId)).toEqual([1, 0]);
      expect(await counts(db, b.tenantId)).toEqual(bBefore);
    },
  );

  it.each(["unbound", "rotated", "reinstall-during-approval"] as const)(
    "keeps shop data when a signed redact outlives its grant (%s)",
    async (scenario) => {
      const world = createFakeWorld("shopify");
      let approval: RedactionApproval | undefined;
      const h = harness(
        db,
        world,
        scenario === "unbound"
          ? {}
          : {
              shopRedactionApproval: async () => {
                if (scenario === "reinstall-during-approval") await h.install(0, false);
                return approval;
              },
            },
      );
      const { grant, tenantId } = await h.install(0, true);
      const ref = { tenant: grant.tenant, app: CONVERT_APP };
      const held = await world.custody.get(ref);
      if (!held) throw new Error("missing fixture grant");
      const signed = world.fake.sign(
        grant.shop,
        "shop/redact",
        shopRedactPayload({
          shopId: String(world.fake.shops[0]?.shopId),
          shopDomain: grant.shop,
        }),
      );
      approval = { tenantId, grantId: held.grantId };
      if (scenario === "rotated") {
        await h.install(0, false);
        expect((await world.custody.get(ref))?.grantId).not.toBe(held.grantId);
      }
      world.fake.expireAccessTokens();
      const before = await counts(db, tenantId);
      expect(before["blocks"]).toBeGreaterThan(0);
      const response = await h.receiver.receive({ rawBody: signed.body, headers: signed.headers });
      expect(response).toMatchObject({ status: 500, outcome: "handler_failed" });
      if (scenario === "reinstall-during-approval") {
        expect((await world.custody.get(ref))?.grantId).not.toBe(held.grantId);
      }
      expect(await counts(db, tenantId)).toEqual(before);
      expect((await tenantState(db, tenantId)).status).toBe("active");
    },
  );

  describe("customers/redact order keys", () => {
    async function seedOrderRows(tenantId: string, orderKey: string): Promise<void> {
      await withTenantTransaction(db.pool, tenantId, async (client) => {
        await client.query(
          `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key)
           values ($1, 'srv', $2, 'opt')`,
          [tenantId, orderKey],
        );
        await client.query(
          "insert into convert.survey_impressions (workspace_id, survey_key, order_id) values ($1, 'srv', $2)",
          [tenantId, orderKey],
        );
        await client.query(
          `insert into convert.experiment_exposures
             (workspace_id, experiment_key, variant_key, subject_token_hash, slot, order_id)
           values ($1, 'exp', 'a', $2, 'slot', $2)`,
          [tenantId, orderKey],
        );
        await client.query(
          `insert into convert.order_receipts (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
           values ($1, $2, '[]', 100, 'USD', now())`,
          [tenantId, orderKey],
        );
      });
    }

    const ORDER_TABLES = [
      "survey_responses",
      "survey_impressions",
      "experiment_exposures",
      "order_receipts",
    ] as const;

    async function rowsFor(tenantId: string, orderKey: string): Promise<number> {
      return withTenantTransaction(db.pool, tenantId, async (client) => {
        let total = 0;
        for (const table of ORDER_TABLES) {
          const res = await client.query<{ n: number }>(
            `select count(*)::int as n from convert.${table} where order_id = $1`,
            [orderKey],
          );
          total += res.rows[0]!.n;
        }
        return total;
      });
    }

    /** A customers/redact body as Shopify sends it: `orders_to_redact` written verbatim into the JSON text. */
    function redactBody(h: Harness, shop: ShopDomain, ordersJson: string): string {
      const shopId = String(h.world.fake.shops[0]?.shopId);
      return `{"shop_id":${shopId},"shop_domain":${JSON.stringify(shop)},"customer":{"id":9001},"orders_to_redact":${ordersJson}}`;
    }

    it("expands numeric ids and order GIDs symmetrically and drops anything else", () => {
      expect(customerRedactOrderKeys(["123"])).toEqual(["gid://shopify/Order/123", "123"]);
      expect(customerRedactOrderKeys(["gid://shopify/Order/123"])).toEqual([
        "gid://shopify/Order/123",
        "123",
      ]);
      expect(customerRedactOrderKeys(["gid://shopify/OrderIdentity/123"])).toEqual([
        "gid://shopify/Order/123",
        "123",
      ]);
      expect(customerRedactOrderKeys([" 77 ", "gid://shopify/Order/77"])).toEqual([
        "gid://shopify/Order/77",
        "77",
      ]);
      expect(
        customerRedactOrderKeys(["gid://archway/Order/88", "gid://archway/Order/ord_x"]),
      ).toEqual(["gid://archway/Order/88", "88", "gid://archway/Order/ord_x"]);
      expect(
        customerRedactOrderKeys([
          "",
          "   ",
          "not-an-order",
          "0123",
          "123456789012345678901",
          "gid://shopify/Order/0",
          "gid://shopify/Customer/123",
          "123\u0000",
          "\u202e123",
          "1\u200b23",
          "12\u2028",
          "gid://shopify/Order/123\n",
        ]),
      ).toEqual([]);
    });

    it.each([
      ["a GID", '["gid://shopify/Order/31001"]'],
      ["a numeric id", "[31001]"],
      ["a numeric string", '["31001"]'],
    ])(
      "erases rows stored under both the GID and the legacy numeric id for %s",
      async (_label, ids) => {
        const h = harness(db, createFakeWorld("shopify"));
        const { grant, tenantId } = await h.install(0, false);
        for (const key of [
          "gid://shopify/Order/31001",
          "31001",
          "gid://shopify/Order/31002",
          "31002",
        ]) {
          await seedOrderRows(tenantId, key);
        }
        const body = redactBody(h, grant.shop, ids);
        expect(await deliver(h, grant.shop, "customers/redact", body)).toMatchObject({
          status: 200,
          outcome: "processed",
        });
        expect(await rowsFor(tenantId, "gid://shopify/Order/31001")).toBe(0);
        expect(await rowsFor(tenantId, "31001")).toBe(0);
        expect(await rowsFor(tenantId, "gid://shopify/Order/31002")).toBe(4);
        expect(await rowsFor(tenantId, "31002")).toBe(4);
      },
    );

    it("erases a mixed list and ignores malformed entries", async () => {
      const h = harness(db, createFakeWorld("shopify"));
      const { grant, tenantId } = await h.install(0, false);
      for (const key of ["gid://shopify/Order/41001", "41002", "gid://shopify/Order/41003"]) {
        await seedOrderRows(tenantId, key);
      }
      const ids =
        '[41001, "gid://shopify/Order/41002", "not-an-order", "\\u202e41003", null, {"id": 41003}]';
      expect(
        await deliver(h, grant.shop, "customers/redact", redactBody(h, grant.shop, ids)),
      ).toMatchObject({ status: 200, outcome: "processed" });
      expect(await rowsFor(tenantId, "gid://shopify/Order/41001")).toBe(0);
      expect(await rowsFor(tenantId, "41002")).toBe(0);
      expect(await rowsFor(tenantId, "gid://shopify/Order/41003")).toBe(4);
    });

    it("keeps order ids above Number.MAX_SAFE_INTEGER exact, erasing only the named order", async () => {
      const h = harness(db, createFakeWorld("shopify"));
      const { grant, tenantId } = await h.install(0, false);
      const named = "9007199254740993";
      const neighbours = ["9007199254740992", "9007199254740994"];
      // JSON.parse would read all three as the same float.
      expect(JSON.parse(`[${named}]`)[0]).toBe(Number(neighbours[0]));
      for (const id of [named, ...neighbours]) {
        await seedOrderRows(tenantId, `gid://shopify/Order/${id}`);
        await seedOrderRows(tenantId, id);
      }
      const response = await deliver(
        h,
        grant.shop,
        "customers/redact",
        redactBody(h, grant.shop, `[${named}]`),
      );
      expect(response).toMatchObject({ status: 200, outcome: "processed" });
      expect(await rowsFor(tenantId, `gid://shopify/Order/${named}`)).toBe(0);
      expect(await rowsFor(tenantId, named)).toBe(0);
      for (const id of neighbours) {
        expect(await rowsFor(tenantId, `gid://shopify/Order/${id}`)).toBe(4);
        expect(await rowsFor(tenantId, id)).toBe(4);
      }
      expect(await redactionAudit(db, tenantId, "customer")).toEqual([2]);
    });

    it("hands onCustomerRedact the same exact order ids Convert erased", async () => {
      const h = harness(db, createFakeWorld("shopify"));
      const { grant, tenantId } = await h.install(0, false);
      const response = await deliver(
        h,
        grant.shop,
        "customers/redact",
        redactBody(h, grant.shop, "[9007199254740993]"),
      );
      expect(response).toMatchObject({ status: 200, outcome: "processed" });
      expect(h.redactedOrders).toEqual([["9007199254740993"]]);
      expect(await redactionAudit(db, tenantId, "customer")).toEqual([0]);
    });

    it("erases no neighbouring order for a decimal, exponent, zero or negative number", async () => {
      const h = harness(db, createFakeWorld("shopify"));
      const { grant, tenantId } = await h.install(0, false);
      // JSON.parse rounds the first four onto exactly these orders.
      const neighbours = ["9007199254740992", "9007199254740993", "1", "1000"];
      for (const id of neighbours) {
        await seedOrderRows(tenantId, `gid://shopify/Order/${id}`);
        await seedOrderRows(tenantId, id);
      }
      const response = await deliver(
        h,
        grant.shop,
        "customers/redact",
        redactBody(
          h,
          grant.shop,
          "[9007199254740993.0, 9.007199254740993e15, 1.00000000000000001, 1e3, 0, -5]",
        ),
      );
      expect(response).toMatchObject({ status: 200, outcome: "processed" });
      for (const id of neighbours) {
        expect(await rowsFor(tenantId, `gid://shopify/Order/${id}`)).toBe(4);
        expect(await rowsFor(tenantId, id)).toBe(4);
      }
      expect(h.redactedOrders).toEqual([[]]);
      expect(await redactionAudit(db, tenantId, "customer")).toEqual([]);
    });

    it("erases post-purchase state recorded under a checkout reference distinct from the order", async () => {
      const h = harness(db, createFakeWorld("shopify"));
      const { grant, tenantId } = await h.install(0, false);
      const reference = randomUUID();
      const unrelated = randomUUID();
      await withTenantTransaction(db.pool, tenantId, async (client) => {
        for (const [ref, order] of [
          [reference, "gid://shopify/Order/123"],
          [unrelated, "gid://shopify/Order/124"],
        ] as const) {
          await client.query(
            `insert into convert.post_purchase_funnel_state
               (workspace_id, reference_id, funnel_key, current_step_key, step_started_at, order_id)
             values ($1, $2, 'recommend', 'first', now(), $3)`,
            [tenantId, ref, order],
          );
          await client.query(
            `insert into convert.post_purchase_changeset_ledger
               (workspace_id, reference_id, funnel_key, step_key, order_id)
             values ($1, $2, 'recommend', 'first', $3)`,
            [tenantId, ref, order],
          );
        }
      });
      const left = (ref: string) =>
        withTenantTransaction(db.pool, tenantId, async (client) => {
          const res = await client.query<{ ledger: number; funnel: number }>(
            `select (select count(*)::int from convert.post_purchase_changeset_ledger where reference_id = $1) as ledger,
                    (select count(*)::int from convert.post_purchase_funnel_state where reference_id = $1) as funnel`,
            [ref],
          );
          return res.rows[0];
        });
      const body = redactBody(h, grant.shop, '["123"]');
      expect(await deliver(h, grant.shop, "customers/redact", body)).toMatchObject({
        status: 200,
        outcome: "processed",
      });
      expect(await left(reference)).toEqual({ ledger: 0, funnel: 0 });
      expect(await left(unrelated)).toEqual({ ledger: 1, funnel: 1 });
    });
  });

  it("shop/redact keeps only structural config audit rows after a real apply and promotion", async () => {
    let approval: RedactionApproval | undefined;
    const h = harness(db, createFakeWorld("shopify"), {
      shopRedactionApproval: async () => approval,
    });
    const { grant, tenantId } = await h.install(0, true);
    const exported = await exportConfigV1(db.pool, tenantId);
    const plan = await diffConfigV1(db.pool, tenantId, exported.config);
    const receipt = await applyConfigV1(db.pool, tenantId, exported.config, {
      actor: "v1-operator",
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "redact-probe-1",
    });
    expect(receipt.idempotency_key).toBe("redact-probe-1");
    const { version } = await exportProfile(db.pool, tenantId);
    await expect(
      promoteExperimentWinner(db.pool, tenantId, {
        actor: "promote-operator",
        experimentKey: "exp_thank_you_monetize_v1",
        winnerVariantKey: "monetize_upsell",
        expectedVersion: version,
        force: true,
      }),
    ).resolves.toMatchObject({ promoted: true });
    const merchantStrings = [
      "test-operator",
      "promote-operator",
      "exp_thank_you_monetize_v1",
      "monetize_upsell",
    ];
    const audit = async () =>
      (
        await db.pool.query<{
          audit_id: string;
          from_version: number;
          to_version: number;
          applied_at: Date;
          actor: string;
          profile_digest: string;
          summary_json: unknown;
        }>(
          `select audit_id, from_version, to_version, applied_at, actor, profile_digest, summary_json
             from convert.config_audit_log where workspace_id = $1 order by applied_at, audit_id`,
          [tenantId],
        )
      ).rows;
    const before = await audit();
    expect(before.length).toBeGreaterThanOrEqual(2);
    for (const text of merchantStrings) expect(JSON.stringify(before)).toContain(text);
    expect((await tenantRecord(db, tenantId))?.receipts).toBe(1);
    const blocked = async () => {
      for (const sql of [
        "update convert.config_audit_log set actor = 'x'",
        "delete from convert.config_audit_log",
      ]) {
        await expect(
          withTenantTransaction(db.pool, tenantId, (client) => client.query(sql)),
        ).rejects.toMatchObject({ code: "42501" });
      }
    };
    await blocked();

    const held = await h.world.custody.get({ tenant: grant.tenant, app: CONVERT_APP });
    approval = { tenantId, grantId: held!.grantId };
    await h.uninstall(0);
    const redact = await deliver(
      h,
      grant.shop,
      "shop/redact",
      shopRedactPayload({
        shopId: String(h.world.fake.shops[0]?.shopId),
        shopDomain: grant.shop,
      }),
    );
    expect(redact).toMatchObject({ status: 200, outcome: "processed" });
    expect(h.outcomes.at(-1)).toEqual({ kind: "applied" });
    expect((await tenantRecord(db, tenantId))?.receipts).toBe(0);
    const after = await audit();
    expect(after).toEqual(
      before.map(({ audit_id, from_version, to_version, applied_at }) => ({
        audit_id,
        from_version,
        to_version,
        applied_at,
        actor: "redacted",
        profile_digest: "redacted",
        summary_json: { redacted: true },
      })),
    );
    for (const text of [...merchantStrings, "v1-operator"]) {
      expect(JSON.stringify(after)).not.toContain(text);
    }
    await blocked();
  });

  describe("audited SECURITY DEFINER receipt redaction", () => {
    it("never lets convert_app delete receipts directly, nor redact another or an active tenant", async () => {
      const h = harness(db, createFakeWorld("shopify", { shops: 2 }));
      const a = await h.install(0, false);
      const b = await h.install(1, false);
      expect((await deliver(h, a.grant.shop, "orders/create", ORDER(901))).outcome).toBe(
        "processed",
      );
      await expect(
        withTenantTransaction(db.pool, a.tenantId, (client) =>
          client.query("delete from convert.order_receipts"),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        withTenantTransaction(db.pool, a.tenantId, (client) =>
          client.query("select convert.redact_tenant_order_receipts($1)", [b.tenantId]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        withTenantTransaction(db.pool, a.tenantId, (client) =>
          client.query("select convert.redact_tenant_order_receipts($1)", [a.tenantId]),
        ),
      ).rejects.toThrow(/not uninstalled/);
      expect((await counts(db, a.tenantId))["order_receipts"]).toBe(1);
      expect(await redactionAudit(db, a.tenantId)).toEqual([]);
    });

    it("completes shop/redact as applied, audits it, and allows a clean reinstall", async () => {
      let approval: RedactionApproval | undefined;
      const h = harness(db, createFakeWorld("shopify"), {
        shopRedactionApproval: async () => approval,
      });
      const { grant, tenantId } = await h.install(0, false);
      const held = await h.world.custody.get({ tenant: grant.tenant, app: CONVERT_APP });
      approval = { tenantId, grantId: held!.grantId };
      expect((await deliver(h, grant.shop, "orders/create", ORDER(902))).outcome).toBe("processed");
      await h.uninstall(0);
      const redact = await deliver(
        h,
        grant.shop,
        "shop/redact",
        shopRedactPayload({
          shopId: String(h.world.fake.shops[0]?.shopId),
          shopDomain: grant.shop,
        }),
      );
      expect(redact).toMatchObject({ status: 200, outcome: "processed" });
      expect(h.outcomes.at(-1)).toEqual({ kind: "applied" });
      const after = await counts(db, tenantId);
      expect(after["order_receipts"]).toBe(0);
      expect(await redactionAudit(db, tenantId)).toEqual([1]);
      expect((await h.install(0, false)).tenantId).toBe(tenantId);
      expect((await tenantState(db, tenantId)).status).toBe("active");
    });
  });

  it("exposes opt-in no-PII privacy handlers that acknowledge without storing anything", async () => {
    const seen: string[] = [];
    const handlers = createNoPiiPrivacyHandlers((request) => {
      seen.push(request.kind);
    });
    await handlers.onCustomerRedact({
      kind: "customer_redact",
    } as unknown as Parameters<typeof handlers.onCustomerRedact>[0]);
    expect(seen).toEqual(["customer_redact"]);
  });

  it("erases Convert's own rows for customers/redact without a host handler, but refuses a data request", async () => {
    const h = harness(db, createFakeWorld("shopify"), { handlePrivacy: false });
    const { grant, tenantId } = await h.install(0, false);
    expect((await deliver(h, grant.shop, "orders/create", ORDER(4401))).outcome).toBe("processed");
    const shop = { shopId: String(h.world.fake.shops[0]?.shopId), shopDomain: grant.shop };
    const redact = await deliver(h, grant.shop, "customers/redact", {
      ...customersRedactPayload(shop, "9001"),
      orders_to_redact: [4401],
    });
    const request = await deliver(
      h,
      grant.shop,
      "customers/data_request",
      customersDataRequestPayload(shop, "9001"),
    );
    expect(redact.status).toBe(200);
    expect((await counts(db, tenantId))["order_receipts"]).toBe(0);
    expect(request.status).toBe(500);
  });

  it("customers/redact erases only the named orders of the requesting shop", async () => {
    const h = harness(db, createFakeWorld("shopify", { shops: 2 }));
    const a = await h.install(0, false);
    const b = await h.install(1, false);
    for (const [shop, id] of [
      [a.grant.shop, 5501],
      [a.grant.shop, 5502],
      [b.grant.shop, 5501],
    ] as const) {
      expect((await deliver(h, shop, "orders/create", ORDER(id))).outcome).toBe("processed");
    }
    for (const tenantId of [a.tenantId, b.tenantId]) {
      for (const order of ["gid://shopify/Order/5501", "gid://shopify/Order/5502"]) {
        await withTenantTransaction(db.pool, tenantId, async (client) => {
          await client.query(
            `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key, other_text)
             values ($1, 'srv', $2, 'other', 'my neighbour told me')`,
            [tenantId, order],
          );
          await client.query(
            "insert into convert.survey_impressions (workspace_id, survey_key, order_id) values ($1, 'srv', $2)",
            [tenantId, order],
          );
          await client.query(
            `insert into convert.experiment_exposures
               (workspace_id, experiment_key, variant_key, subject_token_hash, slot, order_id)
             values ($1, 'exp', 'a', $2, 'slot', $2)`,
            [tenantId, order],
          );
        });
      }
    }
    const perOrder = (tenantId: string, order: string) =>
      withTenantTransaction(db.pool, tenantId, async (client) => {
        const out: Record<string, number> = {};
        for (const table of [
          "survey_responses",
          "survey_impressions",
          "experiment_exposures",
          "order_receipts",
        ]) {
          const res = await client.query<{ n: number }>(
            `select count(*)::int as n from convert.${table} where order_id = $1`,
            [order],
          );
          out[table] = res.rows[0]!.n;
        }
        return out;
      });
    const present = {
      survey_responses: 1,
      survey_impressions: 1,
      experiment_exposures: 1,
      order_receipts: 1,
    };
    const shop = { shopId: String(h.world.fake.shops[0]?.shopId), shopDomain: a.grant.shop };
    const body = { ...customersRedactPayload(shop, "9001"), orders_to_redact: [5501] };
    expect(await deliver(h, a.grant.shop, "customers/redact", body)).toMatchObject({
      status: 200,
      outcome: "processed",
    });
    expect(await perOrder(a.tenantId, "gid://shopify/Order/5501")).toEqual({
      survey_responses: 0,
      survey_impressions: 0,
      experiment_exposures: 0,
      order_receipts: 0,
    });
    expect(await perOrder(a.tenantId, "gid://shopify/Order/5502")).toEqual(present);
    expect(await perOrder(b.tenantId, "gid://shopify/Order/5501")).toEqual(present);
    expect(await redactionAudit(db, a.tenantId, "customer")).toEqual([1]);
    expect(await redactionAudit(db, b.tenantId, "customer")).toEqual([]);
    expect(h.redacts).toEqual(["9001"]);
  });

  it("createConvertCustomerRedactHandler reports deleted rows and skips a shop Convert does not know", async () => {
    const h = harness(db, createFakeWorld("shopify"));
    const { grant, tenantId } = await h.install(0, false);
    expect((await deliver(h, grant.shop, "orders/create", ORDER(6601))).outcome).toBe("processed");
    const request = {
      kind: "customer_redact" as const,
      tenant: grant.tenant,
      webhookId: "w1",
      receivedAt: new Date(),
      customerId: "1",
      ordersToRedact: ["6601", "gid://shopify/Order/6601", " ", "not-an-order"],
    };
    const known = createConvertCustomerRedactHandler({
      pool: db.pool,
      resolveTenantId: async () => tenantId,
    });
    expect(await known(request)).toEqual({ deletedRows: 1 });
    expect(await known(request)).toEqual({ deletedRows: 0 });
    const unknown = createConvertCustomerRedactHandler({
      pool: db.pool,
      resolveTenantId: async () => undefined,
    });
    expect(await unknown(request)).toEqual({ deletedRows: 0 });
    expect(customerRedactOrderKeys(["6601", "gid://shopify/Order/6601", " ", "x"])).toEqual([
      "gid://shopify/Order/6601",
      "6601",
    ]);
  });

  it.each(["no_token", "access_token_expired"] as const)(
    "completes shop/redact for an uninstalled, approved shop whose token is gone (%s)",
    async (reason) => {
      let clock = new Date();
      let approval: RedactionApproval | undefined;
      const h = harness(db, createFakeWorld("shopify"), {
        shopRedactionApproval: async () => approval,
        now: () => clock,
      });
      const { grant, tenantId } = await h.install(0, true);
      const ref = { tenant: grant.tenant, app: CONVERT_APP };
      const held = await h.world.custody.get(ref);
      if (!held) throw new Error("missing fixture grant");
      expect((await deliver(h, grant.shop, "orders/create", ORDER(7701))).outcome).toBe(
        "processed",
      );
      await h.uninstall(0);
      const shop = grant.shop;
      const uninstalled = { id: 1, name: "shop", domain: shop, myshopify_domain: shop };
      expect((await deliver(h, shop, "app/uninstalled", uninstalled)).status).toBe(200);
      if (reason === "no_token") {
        expect(await h.world.custody.delete(ref, { grantId: held.grantId })).toBe(true);
      } else {
        clock = new Date(clock.getTime() + 48 * 3_600_000);
      }
      const body = shopRedactPayload({
        shopId: String(h.world.fake.shops[0]!.shopId),
        shopDomain: shop,
      });

      // Without an approval the shop's data stays.
      const refused = await deliver(h, shop, "shop/redact", body);
      expect(refused.status).toBe(500);
      expect((await counts(db, tenantId))["blocks"]).toBeGreaterThan(0);

      approval = { tenantId, grantId: held.grantId };
      const done = await deliver(h, shop, "shop/redact", body);
      expect(done).toMatchObject({ status: 200, outcome: "processed" });
      expect(h.outcomes.at(-1)).toEqual({ kind: "applied" });
      const after = await counts(db, tenantId);
      for (const table of CONSUMER_TABLES) expect(after[table], table).toBe(0);
      expect(await redactionAudit(db, tenantId)).toEqual([1]);
      expect((await tenantState(db, tenantId)).status).toBe("uninstalled");
    },
  );

  it("shop/redact erases post-purchase rows ledger first, under the exclusive tenant lock, waiting for a retention batch", async () => {
    expect(SHOP_REDACT_TABLES.indexOf("post_purchase_changeset_ledger")).toBeLessThan(
      SHOP_REDACT_TABLES.indexOf("post_purchase_funnel_state"),
    );
    let approval: RedactionApproval | undefined;
    const h = harness(db, createFakeWorld("shopify"), {
      shopRedactionApproval: async () => approval,
    });
    const { grant, tenantId } = await h.install(0, true);
    const ref = { tenant: grant.tenant, app: CONVERT_APP };
    const held = await h.world.custody.get(ref);
    if (!held) throw new Error("missing fixture grant");
    await h.uninstall(0);
    const shop = grant.shop;
    const uninstalled = { id: 1, name: "shop", domain: shop, myshopify_domain: shop };
    expect((await deliver(h, shop, "app/uninstalled", uninstalled)).status).toBe(200);
    expect(await h.world.custody.delete(ref, { grantId: held.grantId })).toBe(true);
    approval = { tenantId, grantId: held.grantId };
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      for (const reference of ["held", "idle"]) {
        await client.query(
          `insert into convert.post_purchase_funnel_state
             (workspace_id, reference_id, funnel_key, current_step_key, step_started_at)
           values ($1, $2, 'recommend', 'upsell', now())`,
          [tenantId, reference],
        );
        await client.query(
          `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
           values ($1, $2, 'recommend', 'upsell')`,
          [tenantId, reference],
        );
      }
    });

    // A retention batch is mid-way through purchase "held". It holds no tenant row lock, only these two.
    const batch = await db.pool.connect();
    try {
      await batch.query("begin");
      await batch.query(`select pg_advisory_xact_lock_shared(${TENANT_LOCK})`, [tenantId]);
      await batch.query(
        "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2, 0))",
        [tenantId, "held"],
      );
      const redact = deliver(
        h,
        shop,
        "shop/redact",
        shopRedactPayload({ shopId: String(h.world.fake.shops[0]!.shopId), shopDomain: shop }),
      );
      for (let waited = 0; ; waited += 20) {
        const waiting = await db.pool.query(
          `select 1 from pg_locks l join pg_database d on d.oid = l.database
            where l.locktype = 'advisory' and not l.granted and d.datname = current_database()`,
        );
        if (waiting.rowCount) break;
        if (waited > 5_000) throw new Error("shop/redact never waited on the tenant lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const during = await counts(db, tenantId);
      expect(during["post_purchase_funnel_state"]).toBe(2);
      expect(during["post_purchase_changeset_ledger"]).toBe(2);
      await batch.query("commit");
      expect(await redact).toMatchObject({ status: 200, outcome: "processed" });
    } finally {
      await batch.query("rollback").catch(() => {});
      batch.release();
    }
    const after = await counts(db, tenantId);
    expect(after["post_purchase_funnel_state"]).toBe(0);
    expect(after["post_purchase_changeset_ledger"]).toBe(0);
  });

  describe("shop/redact lock order", () => {
    /** An active shop whose host already confirms the uninstall, and a `redact` that delivers shop/redact. */
    async function redactable(before: (client: pg.PoolClient, text: string) => Promise<void>) {
      let approval: RedactionApproval | undefined;
      const h = harness(hookedDb(db, before), createFakeWorld("shopify"), {
        shopRedactionApproval: async () => approval,
      });
      const { grant, tenantId } = await h.install(0, true);
      const held = await h.world.custody.get({ tenant: grant.tenant, app: CONVERT_APP });
      if (!held) throw new Error("missing fixture grant");
      await h.uninstall(0);
      approval = { tenantId, grantId: held.grantId };
      const body = shopRedactPayload({
        shopId: String(h.world.fake.shops[0]!.shopId),
        shopDomain: grant.shop,
      });
      return { h, grant, tenantId, redact: () => deliver(h, grant.shop, "shop/redact", body) };
    }

    const LAST_STATEMENT = "set display_name = ''";

    it("takes one advisory lock however many purchases the shop has", async () => {
      const locks: unknown[] = [];
      const { tenantId, redact } = await redactable(async (client, text) => {
        if (!text.includes(LAST_STATEMENT)) return;
        const res = await client.query(
          `select mode, granted, ((classid::bigint << 32) | objid::bigint) as key
             from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`,
        );
        locks.push(...res.rows);
      });
      await seedPurchases(db, tenantId, 250);
      expect((await counts(db, tenantId))["post_purchase_funnel_state"]).toBe(250);
      expect(await redact()).toMatchObject({ status: 200, outcome: "processed" });
      const key = await db.pool.query<{ key: string }>(`select ${TENANT_LOCK} as key`, [tenantId]);
      expect(locks).toEqual([{ mode: "ExclusiveLock", granted: true, key: key.rows[0]!.key }]);
      const after = await counts(db, tenantId);
      expect(after["post_purchase_funnel_state"]).toBe(0);
      expect(after["post_purchase_changeset_ledger"]).toBe(0);
    });

    /** The post-purchase API's own sequence (`lockActivePurchase`, apps/api), one statement at a time. */
    const apiTenant = async (client: pg.PoolClient, tenantId: string) =>
      (
        await client.query<{ status: string }>(
          "select status from convert.tenants where workspace_id = $1 for share",
          [tenantId],
        )
      ).rows[0]?.status;
    const apiPurchase = async (client: pg.PoolClient, tenantId: string, ref: string) => {
      await client.query(`select pg_advisory_xact_lock_shared(${TENANT_LOCK})`, [tenantId]);
      await client.query(
        "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2, 0))",
        [tenantId, ref],
      );
    };

    it("waits for an API call that already holds the tenant row, then erases what it wrote", async () => {
      const { tenantId, redact } = await redactable(async () => {});
      let redacting: ReturnType<typeof redact> | undefined;
      await withTenantTransaction(
        db.pool,
        tenantId,
        async (client) => {
          expect(await apiTenant(client, tenantId)).toBe("active");
          redacting = redact();
          // shop/redact queues on the tenant row; the API's remaining locks must still be free to take.
          await untilBlocked(db, 1);
          await apiPurchase(client, tenantId, "late");
          await client.query(
            `insert into convert.post_purchase_funnel_state
               (workspace_id, reference_id, funnel_key, current_step_key, step_started_at)
             values ($1, 'late', 'recommend', 'upsell', now())`,
            [tenantId],
          );
          await client.query(
            `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
             values ($1, 'late', 'recommend', 'upsell')`,
            [tenantId],
          );
        },
        { lockTimeoutMs: 5_000 },
      );
      expect(await redacting).toMatchObject({ status: 200, outcome: "processed" });
      const after = await counts(db, tenantId);
      expect(after["post_purchase_funnel_state"]).toBe(0);
      expect(after["post_purchase_changeset_ledger"]).toBe(0);
    });

    it("makes API calls, order linking and customers/redact wait at the tenant row, never deadlocking with it", async () => {
      const reached = gate();
      const resume = gate();
      // Pause shop/redact between its two locks, the window in which any out-of-order writer would deadlock with it.
      const { grant, tenantId, redact } = await redactable(async (_client, text) => {
        if (!text.includes("convert.post_purchase_tenant:")) return;
        reached.open();
        await resume.opened;
      });
      await seedPurchases(db, tenantId, 2);
      await db.pool.query(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at, checkout_token)
         values ($1, 'gid://shopify/Order/7001', '[]', 100, 'USD', now(), 'ref-1')`,
        [tenantId],
      );
      const redacting = redact();
      try {
        await reached.opened;
        const api = withTenantTransaction(db.pool, tenantId, (client) =>
          apiTenant(client, tenantId),
        );
        const linking = withTenantTransaction(db.pool, tenantId, async (client) => {
          const res = await client.query<{ n: number }>(
            "select convert.link_post_purchase_orders($1, array['ref-2'], array['9001']) as n",
            [tenantId],
          );
          return res.rows[0]!.n;
        });
        const customer = createConvertCustomerRedactHandler({
          pool: db.pool,
          resolveTenantId: async () => tenantId,
        })({
          kind: "customer_redact",
          tenant: grant.tenant,
          webhookId: "w1",
          receivedAt: new Date(),
          customerId: "1",
          ordersToRedact: ["7001"],
        });
        const settled = Promise.allSettled([redacting, api, linking, customer]);
        await untilBlocked(db, 3);
        resume.open();
        expect(await settled).toMatchObject([
          { status: "fulfilled", value: { status: 200, outcome: "processed" } },
          { status: "fulfilled", value: "uninstalled" },
          { status: "fulfilled", value: 0 },
          { status: "fulfilled", value: { deletedRows: 0 } },
        ]);
      } finally {
        resume.open();
      }
      const after = await counts(db, tenantId);
      for (const table of CONSUMER_TABLES) expect(after[table], table).toBe(0);
    });
  });

  it("still refuses shop/redact without a token while the tenant was never uninstalled", async () => {
    const h = harness(db, createFakeWorld("shopify"), {
      shopRedactionApproval: async () => ({ tenantId, grantId: "any-grant" }),
    });
    const { grant, tenantId } = await h.install(0, true);
    const ref = { tenant: grant.tenant, app: CONVERT_APP };
    const held = await h.world.custody.get(ref);
    expect(await h.world.custody.delete(ref, { grantId: held!.grantId })).toBe(true);
    const before = await counts(db, tenantId);
    const result = await deliver(
      h,
      grant.shop,
      "shop/redact",
      shopRedactPayload({ shopId: String(h.world.fake.shops[0]!.shopId), shopDomain: grant.shop }),
    );
    expect(result.status).toBe(500);
    expect(await counts(db, tenantId)).toEqual(before);
    expect((await tenantState(db, tenantId)).status).toBe("active");
  });

  it("does not mutate a shop while the host cannot confirm the grant", async () => {
    const h = harness(db, createFakeWorld("shopify"));
    const { grant, tenantId } = await h.install(0, true);
    const before = await counts(db, tenantId);
    h.world.fake.failAdmin(503);
    const result = await deliver(
      h,
      grant.shop,
      "shop/redact",
      shopRedactPayload({
        shopId: String(h.world.fake.shops[0]?.shopId),
        shopDomain: grant.shop,
      }),
    );
    expect(result.status).toBe(500);
    expect(await counts(db, tenantId)).toEqual(before);
    expect((await tenantState(db, tenantId)).status).toBe("active");
  });

  it("ignores an old lifecycle delivery while the shop's token is still live", async () => {
    const h = harness(db, createFakeWorld("shopify"));
    const { grant, tenantId } = await h.install(0, true);
    const before = await counts(db, tenantId);
    const redact = await deliver(
      h,
      grant.shop,
      "shop/redact",
      shopRedactPayload({
        shopId: String(h.world.fake.shops[0]?.shopId),
        shopDomain: grant.shop,
      }),
    );
    expect(redact.status).toBe(200);
    expect(h.outcomes).toEqual([{ kind: "skipped_install_live" }]);
    expect(await counts(db, tenantId)).toEqual(before);
    expect((await tenantState(db, tenantId)).status).toBe("active");
  });

  it("refuses a lifecycle body that names another shop and changes nothing", async () => {
    const h = harness(db, createFakeWorld("shopify", { shops: 2 }));
    const a = await h.install(0, true);
    const b = await h.install(1, true);
    await h.uninstall(0);
    const bBefore = await counts(db, b.tenantId);
    const forged = await deliver(
      h,
      a.grant.shop,
      "shop/redact",
      shopRedactPayload({ shopId: "1", shopDomain: b.grant.shop }),
    );
    expect(forged.status).toBe(400);
    expect(h.refused).toEqual(["shop_domain_mismatch"]);
    expect(await counts(db, b.tenantId)).toEqual(bBefore);
    expect((await counts(db, a.tenantId))["blocks"]).toBeGreaterThan(0);
  });
});

describe("Convert OAuth handler", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb(4);
  });
  afterAll(async () => {
    await db.drop();
  });

  it.each(["shopify", "commerce"] as const)(
    "installs %s end to end, then reactivates the same tenant on reinstall",
    async (kind) => {
      const world = createFakeWorld(kind);
      const tenantIds = new Map<string, string>();
      const oauth = oauthHandler(db, world, tenantIds);
      const shop = world.shop(0);

      const done = await runInstall(oauth, world, 0);
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ status: "installed", shop });
      expect(done.headers.get("cache-control")).toBe("private, no-store");
      expect(tenantIds.size).toBe(1);
      const tenantId = [...tenantIds.values()][0]!;
      const first = await tenantState(db, tenantId);
      expect(first.status).toBe("active");
      expect(first.connections).toEqual([{ status: "active", uninstalled_at: null }]);

      await withTenantTransaction(db.pool, tenantId, async (client) => {
        await client.query(
          "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
          [tenantId],
        );
        await client.query(
          "update convert.host_connections set status = 'disconnected', uninstalled_at = now() where workspace_id = $1",
          [tenantId],
        );
      });
      const again = await runInstall(oauth, world, 0);
      expect(again.status).toBe(200);
      expect([...tenantIds.values()]).toEqual([tenantId]);
      expect(await tenantState(db, tenantId)).toEqual(first);
    },
  );

  it("recovers the same tenant when the first install cannot publish its resolver binding", async () => {
    const world = createFakeWorld("shopify");
    const tenantIds = new Map<string, string>();
    const index = vi.spyOn(tenantIds, "set").mockImplementationOnce(() => {
      throw new Error("index unavailable");
    });
    const oauth = oauthHandler(db, world, tenantIds);
    await expect(runInstall(oauth, world, 0)).rejects.toThrow("index unavailable");
    const firstTenantId = index.mock.calls[0]![1];
    expect(tenantIds.size).toBe(0);
    expect((await runInstall(oauth, world, 0)).status).toBe(200);
    expect([...tenantIds.values()]).toEqual([firstTenantId]);
    expect((await tenantState(db, firstTenantId)).connections).toHaveLength(1);
  });

  it("locks an existing random tenant through grant replacement, even when custody misses", async () => {
    const world = createFakeWorld("shopify");
    const shopId = String(world.fake.shops[0]!.shopId);
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
      clientId: "app-client", // Optional profile metadata is outside this shop key.
    });
    const tenantIds = new Map([[tenant.tenantKey, tenant.tenantId]]);
    const oauth = oauthHandler(db, world, tenantIds);
    expect((await runInstall(oauth, world, 0)).status).toBe(200);
    const put = vi.spyOn(world.custody, "put").mockImplementationOnce(async () => {
      await expect(
        withTenantTransaction(db.pool, tenant.tenantId, (client) =>
          client.query("select 1 from convert.tenants for update nowait"),
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      return false;
    });
    expect((await runInstall(oauth, world, 0)).status).toBe(200);
    expect(put).toHaveBeenCalledTimes(2);
    expect([...tenantIds.values()]).toEqual([tenant.tenantId]);
  });

  it.each(["missing", "mismatched"] as const)(
    "refuses an existing random tenant when its binding is %s",
    async (scenario) => {
      const world = createFakeWorld("shopify", { shops: 2 });
      const [first, second] = world.fake.shops;
      const key = `shop:shopify:shopify:${first!.shopId}`;
      const tenant = await provisionTenant(db.pool, {
        tenantKey: key,
        host: "shopify",
        deployment: "shopify",
        shopId: String(first!.shopId),
      });
      const tenantIds = new Map<string, string>();
      if (scenario === "mismatched") {
        tenantIds.set(`shop:shopify:shopify:${second!.shopId}`, tenant.tenantId);
      }
      const put = vi.spyOn(world.custody, "put");
      const oauth = oauthHandler(db, world, tenantIds);
      const result = await runInstall(oauth, world, scenario === "missing" ? 0 : 1);
      expect(result.status).toBe(502);
      expect(put.mock.calls).toHaveLength(0);
      expect((await tenantState(db, tenant.tenantId)).connections).toHaveLength(0);
    },
  );

  it("does not provision a first install with insufficient scopes", async () => {
    const world = createFakeWorld("shopify", { scopes: ["write_discounts"] });
    const tenantIds = new Map<string, string>();
    const rejected = await runInstall(oauthHandler(db, world, tenantIds), world, 0);
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({ error: "scope_insufficient" });
    expect(tenantIds.size).toBe(0);
    // A duplicate tenant key would prevent an ordinary provision even under RLS.
    const shopId = String(world.fake.shops[0]!.shopId);
    await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
  });

  it("keeps a disconnected tenant inactive when consent lacks scopes or custody cannot commit", async () => {
    const world = createFakeWorld("shopify");
    const h = harness(db, world);
    const { tenantId, grant } = await h.install(0, false);
    await h.uninstall(0);
    const body = { id: 1, name: "shop", domain: grant.shop, myshopify_domain: grant.shop };
    expect((await deliver(h, grant.shop, "app/uninstalled", body)).status).toBe(200);
    const before = await tenantState(db, tenantId);
    expect(before.status).toBe("uninstalled");
    const insufficient = oauthHandler(
      db,
      {
        ...world,
        oauth: { ...world.oauth, host: { ...world.host, scopes: ["write_discounts"] } },
      },
      h.tenantIds,
    );
    const rejected = await runInstall(insufficient, world, 0);
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({ error: "scope_insufficient" });
    expect(await tenantState(db, tenantId)).toEqual(before);

    const put = vi.spyOn(world.custody, "put").mockResolvedValue(false);
    const failed = await runInstall(oauthHandler(db, world, h.tenantIds), world, 0);
    expect(failed.status).toBe(502);
    expect(put.mock.calls.length).toBeGreaterThan(0);
    expect(await tenantState(db, tenantId)).toEqual(before);
  });

  it("fails closed on a missing session, a bad shop and a tampered callback", async () => {
    const world = createFakeWorld("shopify");
    const tenantIds = new Map<string, string>();
    const oauth = oauthHandler(db, world, tenantIds);
    const noSession = createConvertOAuthHandler({
      pool: db.pool,
      oauth: world.oauth,
      apiVersion: "2026-10",
      sessionId: () => undefined,
      priorState: () => Promise.resolve("absent"),
      resolveTenantId: () => Promise.resolve(undefined),
    });
    const browser = createFakeBrowser();

    const start = `https://app.example/oauth/start?shop=${world.shop(0)}`;
    expect((await noSession.start(browser.request(start))).status).toBe(401);
    expect((await noSession.callback(browser.request(start))).status).toBe(401);

    const bad = await oauth.start(
      browser.request("https://app.example/oauth/start?shop=evil.example.com"),
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_shop" });

    const started = await oauth.start(browser.request(start));
    browser.receive(started.headers.getSetCookie());
    const { callbackUrl } = world.fake.consent(started.headers.get("location") ?? "");
    const tampered = new URL(callbackUrl);
    tampered.searchParams.set("hmac", "0".repeat(64));
    const refused = await oauth.callback(browser.request(tampered.toString()));
    expect(refused.status).toBe(400);
    expect(oauth.installedTenantId?.(refused)).toBeUndefined();
    expect(tenantIds.size).toBe(0);
  });
});
