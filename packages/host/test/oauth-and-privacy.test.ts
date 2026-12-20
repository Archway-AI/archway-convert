import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyProfile } from "@archwayai/convert-config";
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
  createConvertOAuthHandler,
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
  } = {},
): Harness {
  const { handlePrivacy = true } = options;
  const tenantIds = new Map<string, string>();
  const dataRequests: ConvertDataRequestRecord[] = [];
  const redacts: string[] = [];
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
          return Promise.resolve();
        },
    onShopLifecycleHandled: (_event, outcome) => {
      outcomes.push(outcome);
      return Promise.resolve();
    },
  });
  return {
    world,
    receiver,
    tenantIds,
    dataRequests,
    redacts,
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

async function redactionAudit(db: TestDb, tenantId: string): Promise<number[]> {
  return withTenantTransaction(db.pool, tenantId, async (client) => {
    const res = await client.query<{ deleted_receipt_count: number }>(
      "select deleted_receipt_count from convert.gdpr_redaction_audit order by redacted_at",
    );
    return res.rows.map((r) => r.deleted_receipt_count);
  });
}

async function tenantState(db: TestDb, tenantId: string) {
  return withTenantTransaction(db.pool, tenantId, async (client) => {
    const tenant = await client.query<{ status: string }>(
      "select status from convert.tenants where tenant_id = $1",
      [tenantId],
    );
    const connection = await client.query<{ status: string; uninstalled_at: Date | null }>(
      "select status, uninstalled_at from convert.host_connections where tenant_id = $1",
      [tenantId],
    );
    return { status: tenant.rows[0]?.status, connections: connection.rows };
  });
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
               (tenant_id, reference_id, funnel_key, current_step_key, step_started_at)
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

      // A rebuild enqueued before the purge may start after it, with receipts still present.
      await runner.runUntilIdle("test-worker");
      expect(await runner.getRun(queued.runId)).toMatchObject({
        status: "completed",
        output: { edges: 0 },
      });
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

  it("refuses to acknowledge privacy requests without a handler", async () => {
    const h = harness(db, createFakeWorld("shopify"), { handlePrivacy: false });
    const { grant } = await h.install(0, false);
    const shop = { shopId: String(h.world.fake.shops[0]?.shopId), shopDomain: grant.shop };
    const redact = await deliver(
      h,
      grant.shop,
      "customers/redact",
      customersRedactPayload(shop, "9001"),
    );
    const request = await deliver(
      h,
      grant.shop,
      "customers/data_request",
      customersDataRequestPayload(shop, "9001"),
    );
    expect(redact.status).toBe(500);
    expect(request.status).toBe(500);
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
          "update convert.tenants set status = 'uninstalled' where tenant_id = $1",
          [tenantId],
        );
        await client.query(
          "update convert.host_connections set status = 'disconnected', uninstalled_at = now() where tenant_id = $1",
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
