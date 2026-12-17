import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  createMemoryDeliveryLog,
  createMemoryReplayLedger,
  Secret,
  tenantKeyToString,
  uninstallApp,
  type InstallGrant,
  type ShopDomain,
  type TenantKey,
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
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  CONVERT_APP,
  createConvertOAuthHandler,
  createConvertWebhookBridge,
  SHOP_REDACT_TABLES,
  type ConvertDataRequestRecord,
  type ShopLifecycleOutcome,
} from "../src/oauth-and-privacy.ts";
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
      tenantIds.set(tenantKeyToString(grant.tenant), tenantId);
      grants.set(grant.shop, grant);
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
  const shops = new Map<ShopDomain, TenantKey>();
  const dataRequests: ConvertDataRequestRecord[] = [];
  const redacts: string[] = [];
  const outcomes: ShopLifecycleOutcome[] = [];
  const refused: string[] = [];
  const grants = new Map<string, InstallGrant>();
  const oauth = oauthHandler(db, world, tenantIds, grants);
  const receiver = createConvertWebhookBridge({
    pool: db.pool,
    host: world.host,
    tenants: ({ shop }) => Promise.resolve(shops.get(shop)),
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
      shops.set(grant.shop, grant.tenant);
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
      const bBefore = await counts(db, b.tenantId);
      const aBefore = await counts(db, a.tenantId);
      expect(aBefore["copurchase_edges"]).toBeGreaterThan(0);
      expect(bBefore["copurchase_edges"]).toBeGreaterThan(0);
      if (kind === "shopify") {
        expect(aBefore["blocks"]).toBeGreaterThan(0);
        expect(aBefore["experiments"]).toBeGreaterThan(0);
      }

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
      expect(redact).toMatchObject({ status: 500, outcome: "handler_failed" });

      const aAfter = await counts(db, a.tenantId);
      for (const table of SHOP_REDACT_TABLES) expect(aAfter[table]).toBe(0);
      expect((await tenantState(db, a.tenantId)).status).toBe("uninstalled");
      // The runtime role cannot delete append-only receipts (migration 0002): they are retained and reported.
      expect(aAfter["order_receipts"]).toBe(1);
      expect(h.outcomes.at(-1)).toEqual({
        kind: "redaction_incomplete",
        retainedTables: ["order_receipts"],
      });

      expect(await counts(db, b.tenantId)).toEqual(bBefore);
      expect((await tenantState(db, b.tenantId)).status).toBe("active");

      // A repeated delivery of the same redact leaves the same result.
      const repeat = await deliver(
        h,
        a.grant.shop,
        "shop/redact",
        shopRedactPayload({
          shopId: String(h.world.fake.shops[0]?.shopId),
          shopDomain: a.grant.shop,
        }),
      );
      expect(repeat.status).toBe(500);
      expect(await counts(db, b.tenantId)).toEqual(bBefore);
    },
  );

  it.each(["unbound", "rotated"] as const)(
    "keeps shop data when a signed redact outlives its grant (%s)",
    async (scenario) => {
      const world = createFakeWorld("shopify");
      let approval: RedactionApproval | undefined;
      const h = harness(
        db,
        world,
        scenario === "unbound" ? {} : { shopRedactionApproval: async () => approval },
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
      if (scenario === "rotated") {
        approval = { tenantId, grantId: held.grantId };
        await h.install(0, false);
        expect((await world.custody.get(ref))?.grantId).not.toBe(held.grantId);
      }
      world.fake.expireAccessTokens();
      const before = await counts(db, tenantId);
      expect(before["blocks"]).toBeGreaterThan(0);
      const response = await h.receiver.receive({ rawBody: signed.body, headers: signed.headers });
      expect(response).toMatchObject({ status: 500, outcome: "handler_failed" });
      expect(await counts(db, tenantId)).toEqual(before);
      expect((await tenantState(db, tenantId)).status).toBe("active");
    },
  );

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
    expect(tenantIds.size).toBe(0);
  });
});
