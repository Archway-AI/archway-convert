import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { parseConvertProfile } from "@archwayai/convert-config";
import {
  ensureManagedShopifyTenant,
  managedShopifyTenantId,
  provisionTenant,
  withTenantTransaction,
} from "@archwayai/convert-db";
import {
  deriveOAuthTenantId,
  hashCartToken,
  parseTenantKey,
  recordExposure,
  Secret,
  SHOPIFY_DEPLOYMENT,
  type TenantKey,
} from "@archwayai/convert-host";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createApp,
  MAX_SHOPIFY_SHELL_BODY_BYTES,
  MAX_SHOPIFY_SHELL_ORDER_EVENT_BODY_BYTES,
  MAX_SHOPIFY_SHELL_ORDER_PAYLOAD_BYTES,
  shopifyShellBridgeRoutes,
  signShopifyShellBridgePayload,
} from "../src/index.ts";
import { createReplayGuard } from "../src/signature.ts";
import { createHarness, PROVIDER_SECRET, SUBJECT_KEY, type Harness } from "./support/harness.ts";

const SHELL_SECRET = new Secret("shell-provisioning-secret-" + randomUUID());
const API_KEY = "shell-bridge-api-key-0123456789ab";
const APP_SECRET = "shopify-app-secret-" + randomUUID();
const PREFIX = "/v1/host/shopify/shell";
const SECURITY_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const nonce = (): string => randomBytes(16).toString("hex");
const nowSeconds = (): string => String(Math.floor(Date.now() / 1000));
let shopSeq = 0;
/** A fresh shop: a unique Shopify numeric id and its `*.myshopify.com` domain. */
function newShop(): { shopId: string; shopDomain: string } {
  shopSeq += 1;
  const shopId = String(70_000_000_000 + Math.floor(Math.random() * 1_000_000) * 100 + shopSeq);
  return { shopId, shopDomain: `shell-${shopId}.myshopify.com` };
}
function keyFor(shopId: string): TenantKey {
  const parsed = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId,
  });
  if (!parsed.ok) throw new Error("bad shop id");
  return parsed.value;
}

interface ShellInit {
  readonly secret?: Secret;
  readonly timestamp?: string;
  readonly nonce?: string;
  /** Signs this path instead of the one requested. */
  readonly signPath?: string;
  readonly signMethod?: string;
  /** Signs these bytes instead of the ones sent. */
  readonly signBody?: string;
  readonly contentType?: string | null;
  readonly signature?: string | null;
  readonly headers?: Record<string, string>;
}

function shellRequest(
  route: string,
  body: unknown,
  init: ShellInit = {},
): { path: string; init: RequestInit } {
  const path = route.startsWith("/v1/") ? route : `${PREFIX}/${route}`;
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const timestamp = init.timestamp ?? nowSeconds();
  const n = init.nonce ?? nonce();
  const signature =
    init.signature === undefined
      ? signShopifyShellBridgePayload(init.secret ?? SHELL_SECRET, {
          method: init.signMethod,
          path: init.signPath ?? path,
          timestamp,
          nonce: n,
          body: init.signBody ?? raw,
        })
      : init.signature;
  const headers: Record<string, string> = {
    "x-archway-timestamp": timestamp,
    "x-archway-nonce": n,
    ...(signature === null ? {} : { "x-archway-signature": signature }),
    ...(init.contentType === null
      ? {}
      : { "content-type": init.contentType ?? "application/json" }),
    ...init.headers,
  };
  return { path, init: { method: "POST", headers, body: raw } };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A Shopify App Bridge HS256 session token for the embedded Admin of `shop`. */
function adminToken(shop: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const input =
    b64({ alg: "HS256", typ: "JWT" }) +
    "." +
    b64({
      iss: `https://${shop}/admin`,
      dest: `https://${shop}`,
      aud: API_KEY,
      sub: "42",
      exp: iat + 60,
      nbf: iat,
      iat,
      jti: randomUUID(),
      sid: "session-id",
    });
  return input + "." + createHmac("sha256", APP_SECRET).update(input).digest("base64url");
}

function expectSecured(res: Response): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(res.headers.get(name), name).toBe(value);
  }
}

describe("Shopify shell provisioning bridge on PostgreSQL 18", () => {
  let h: Harness;
  let app: Hono;

  const shell = async (route: string, body: unknown, init?: ShellInit) => {
    const request = shellRequest(route, body, init);
    const res = await app.request(request.path, request.init);
    expectSecured(res);
    return res;
  };
  const admin = (shop: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${adminToken(shop)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  async function tenantRow(tenantId: string) {
    return withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const tenant = await client.query<{
        tenant_key: string;
        status: string;
        shop_id: string | null;
        display_name: string;
        deployment: string;
      }>(
        "select tenant_key, status, shop_id, display_name, deployment from convert.tenants where tenant_id = $1",
        [tenantId],
      );
      const connection = await client.query<{
        status: string;
        shop_domain: string;
        scopes: string[];
        api_version: string;
        uninstalled_at: Date | null;
      }>(
        "select status, shop_domain, scopes, api_version, uninstalled_at from convert.host_connections where tenant_id = $1",
        [tenantId],
      );
      return { tenant: tenant.rows[0], connection: connection.rows[0] };
    });
  }

  async function connections(tenantId: string) {
    return withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const res = await client.query<{ deployment: string; status: string; scopes: string[] }>(
        "select deployment, status, scopes from convert.host_connections where tenant_id = $1",
        [tenantId],
      );
      return res.rows;
    });
  }

  async function provision(shop: { shopId: string; shopDomain: string }, extra = {}) {
    const res = await shell("provision", { ...shop, scopes: ["read_products"], ...extra });
    expect(res.status).toBe(200);
    return (await res.json()) as { tenantId: string; created: boolean; status: string };
  }

  beforeAll(async () => {
    h = await createHarness({
      shopifyAdminSessionAuth: { apiKey: API_KEY, appSecret: new Secret(APP_SECRET) },
      shopifyShellProvisioningSecret: SHELL_SECRET,
      dedupeReplays: true,
    });
    app = h.app;
  });

  afterAll(async () => {
    await h.db.drop();
  });

  describe("fail-closed mounting", () => {
    it("answers 404 on every shell path when the secret is unset", async () => {
      const unconfigured = createApp({
        pool: h.db.pool,
        hostPort: h.hostPort,
        subjectHashKey: SUBJECT_KEY,
        providerSecret: PROVIDER_SECRET,
        resolveAdminSession: () => null,
        rateLimits: false,
      });
      for (const route of [
        "provision",
        "uninstall",
        "redact-shop",
        "redact-customer",
        "order-event",
        "nope",
      ]) {
        const request = shellRequest(route, { ...newShop(), scopes: [] });
        const res = await unconfigured.request(request.path, request.init);
        expect(res.status, route).toBe(404);
        expectSecured(res);
      }
      const get = await unconfigured.request(`${PREFIX}/provision`);
      expect(get.status).toBe(404);
      expectSecured(get);
    });

    it("refuses a weak secret at startup", () => {
      expect(() =>
        createApp({
          pool: h.db.pool,
          hostPort: h.hostPort,
          subjectHashKey: SUBJECT_KEY,
          providerSecret: PROVIDER_SECRET,
          resolveAdminSession: () => null,
          shopifyShellProvisioningSecret: new Secret("short"),
        }),
      ).toThrow(/shopifyShellProvisioningSecret must be at least 16 bytes/);
    });

    it("answers 404 on an unknown subpath or method without authenticating", async () => {
      expect((await shell("other", {})).status).toBe(404);
      const get = await app.request(`${PREFIX}/provision`);
      expect(get.status).toBe(404);
      expectSecured(get);
    });
  });

  describe("request authentication", () => {
    const body = () => ({ ...newShop(), scopes: [] });

    it("requires an application/json media type", async () => {
      for (const contentType of [null, "text/plain", "application/jsonx", "multipart/form-data"]) {
        const res = await shell("provision", body(), { contentType });
        expect(res.status, String(contentType)).toBe(415);
        expect(await res.json()).toEqual({ error: "invalid_content_type" });
      }
      expect(
        (await shell("provision", body(), { contentType: "Application/JSON; charset=utf-8" }))
          .status,
      ).toBe(200);
    });

    it("refuses a missing, malformed or wrong-key signature", async () => {
      const good = shellRequest("provision", body()).init.headers as Record<string, string>;
      for (const signature of [
        null,
        "",
        "v1=" + "a".repeat(64),
        "v2=" + "A".repeat(64),
        "v2=" + "a".repeat(63),
        good["x-archway-signature"]!.replace(/.$/, (ch) => (ch === "0" ? "1" : "0")),
      ]) {
        const res = await shell("provision", body(), { signature });
        expect(res.status, String(signature)).toBe(401);
      }
      const wrongKey = await shell("provision", body(), {
        secret: new Secret("another-secret-0123456789abcdef"),
      });
      expect(wrongKey.status).toBe(401);
      expect(await wrongKey.json()).toEqual({ error: "invalid_signature" });
    });

    it("binds the body, path, method, timestamp and nonce", async () => {
      const shop = body();
      const cases: ShellInit[] = [
        { signBody: JSON.stringify({ ...shop, scopes: ["write_orders"] }) },
        { signPath: `${PREFIX}/uninstall` },
        { signPath: `${PREFIX}/provision/` },
        { signMethod: "PUT" },
      ];
      for (const init of cases) {
        expect((await shell("provision", shop, init)).status, JSON.stringify(init)).toBe(401);
      }
      // A signature computed for one timestamp or nonce does not verify with another.
      const ts = nowSeconds();
      const n = nonce();
      const signature = signShopifyShellBridgePayload(SHELL_SECRET, {
        path: `${PREFIX}/provision`,
        timestamp: ts,
        nonce: n,
        body: JSON.stringify(shop),
      });
      expect(
        (await shell("provision", shop, { timestamp: String(Number(ts) - 1), nonce: n, signature }))
          .status,
      ).toBe(401);
      expect(
        (await shell("provision", shop, { timestamp: ts, nonce: nonce(), signature })).status,
      ).toBe(401);
      expect((await shell("provision", shop, { timestamp: ts, nonce: n, signature })).status).toBe(
        200,
      );
    });

    it("refuses malformed headers and timestamps outside the window", async () => {
      const now = Math.floor(Date.now() / 1000);
      for (const timestamp of [
        String(now - 301),
        String(now + 301),
        "",
        "1e9",
        `${now}.0`,
        "-1",
        "1".repeat(13),
      ]) {
        expect((await shell("provision", body(), { timestamp })).status, timestamp).toBe(401);
      }
      const stale = await shell("provision", body(), { timestamp: String(now - 301) });
      expect(await stale.json()).toEqual({ error: "stale_timestamp" });
      for (const n of ["A".repeat(32), "a".repeat(31), "a".repeat(129), "g".repeat(32)]) {
        expect((await shell("provision", body(), { nonce: n })).status, n).toBe(401);
      }
      const freshNow = Math.floor(Date.now() / 1000);
      expect((await shell("provision", body(), { timestamp: String(freshNow - 295) })).status).toBe(
        200,
      );
    });

    it("rejects a replayed request", async () => {
      const request = shellRequest("provision", body());
      const first = await app.request(request.path, request.init);
      expect(first.status).toBe(200);
      const again = await app.request(request.path, request.init);
      expect(again.status).toBe(401);
      expect(await again.json()).toEqual({ error: "replayed_request" });
      expectSecured(again);
    });

    it("refuses a body over 64 KiB before verifying it", async () => {
      const big = JSON.stringify({
        ...body(),
        scopes: [],
        pad: "x".repeat(MAX_SHOPIFY_SHELL_BODY_BYTES),
      });
      const res = await shell("provision", big);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "payload_too_large" });
    });

    it("answers 400 for a verified but invalid body", async () => {
      const shop = newShop();
      for (const bad of [
        "not json",
        [],
        { ...shop },
        { ...shop, scopes: [], extra: true },
        { ...shop, scopes: ["Bad Scope"] },
        { ...shop, scopes: ["read_products", "read_products"] },
        { ...shop, scopes: Array.from({ length: 65 }, (_, i) => `s${"a".repeat(i % 60)}`) },
        { ...shop, scopes: [], displayName: "x".repeat(201) },
        { ...shop, scopes: [], displayName: "bad\u0007name" },
        { ...shop, shopDomain: "Shell.myshopify.com", scopes: [] },
        { ...shop, shopDomain: "shell.example.com", scopes: [] },
        { ...shop, shopDomain: "https://shell.myshopify.com", scopes: [] },
        { ...shop, shopId: "", scopes: [] },
        { ...shop, shopId: " 123", scopes: [] },
        { ...shop, shopId: "gid://shopify/Shop/1", scopes: [] },
        { ...shop, shopId: "12\u0000", scopes: [] },
      ]) {
        const res = await shell("provision", bad);
        expect(res.status, JSON.stringify(bad)).toBe(400);
      }
    });

    it("answers 503 with Retry-After when the replay window is full", async () => {
      const bridge = new Hono();
      bridge.route(
        PREFIX,
        shopifyShellBridgeRoutes({
          pool: h.db.pool,
          secret: SHELL_SECRET,
          replayGuard: createReplayGuard({ maxEntries: 1 }),
        }),
      );
      const send = async () => {
        const request = shellRequest("redact-customer", { ...newShop(), ordersToRedact: [] });
        return bridge.request(request.path, request.init);
      };
      expect((await send()).status).toBe(200);
      const saturated = await send();
      expect(saturated.status).toBe(503);
      expect(saturated.headers.get("retry-after")).toBe("5");
      expect(await saturated.json()).toEqual({ error: "replay_guard_saturated" });
      expectSecured(saturated);
    });
  });

  describe("provision", () => {
    it("creates a deterministic tenant whose Shopify Admin session works at once", async () => {
      const shop = newShop();
      expect((await admin(shop.shopDomain, "GET", "/v1/config/export")).status).toBe(403);
      const res = await shell("provision", {
        ...shop,
        scopes: ["read_products", "write_orders"],
        displayName: "Shell Shop",
      });
      expect(res.status).toBe(200);
      const tenantId = deriveOAuthTenantId(keyFor(shop.shopId));
      expect(tenantId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(await res.json()).toEqual({
        status: "active",
        tenantId,
        shopDomain: shop.shopDomain,
        created: true,
      });
      expect(await tenantRow(tenantId)).toMatchObject({
        tenant: {
          tenant_key: `shop:shopify:shopify:${shop.shopId}`,
          status: "active",
          shop_id: shop.shopId,
          display_name: "Shell Shop",
          deployment: "shopify",
        },
        connection: {
          status: "active",
          shop_domain: shop.shopDomain,
          scopes: ["read_products", "write_orders"],
          api_version: "2026-10",
          uninstalled_at: null,
        },
      });

      const exported = await admin(shop.shopDomain, "GET", "/v1/config/export");
      expect(exported.status).toBe(200);
      const config = (await exported.json()) as {
        tenantId: string;
        profile: unknown;
        version: number;
        digest: string;
      };
      expect(config.tenantId).toBe(tenantId);
      expect((await admin(shop.shopDomain, "GET", "/v1/analytics/overview?days=7")).status).toBe(
        200,
      );
      const applied = await admin(shop.shopDomain, "PUT", "/v1/config/apply", {
        profile: config.profile,
        expectedVersion: config.version,
        expectedDigest: config.digest,
      });
      expect(applied.status).toBe(200);
    });

    it("is idempotent: a repeat updates scopes, keeps the name unless given, and reports created false", async () => {
      const shop = newShop();
      const first = await provision(shop, { displayName: "First" });
      expect(first.created).toBe(true);
      const again = await shell("provision", {
        ...shop,
        scopes: ["read_orders", "write_discounts"],
      });
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ tenantId: first.tenantId, created: false });
      expect(await tenantRow(first.tenantId)).toMatchObject({
        tenant: { display_name: "First", status: "active" },
        connection: { scopes: ["read_orders", "write_discounts"], status: "active" },
      });
    });

    it("adopts a legacy random-id tenant that is the same shop", async () => {
      const shop = newShop();
      const legacy = await provisionTenant(h.db.pool, {
        tenantKey: `shop:shopify:shopify:${shop.shopId}`,
        host: "shopify",
        deployment: "shopify",
        shopId: shop.shopId,
      });
      await withTenantTransaction(h.db.pool, legacy.tenantId, (client) =>
        client.query(
          `insert into convert.host_connections (tenant_id, host, deployment, shop_domain, api_version, status)
           values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
          [legacy.tenantId, shop.shopDomain],
        ),
      );
      expect(legacy.tenantId).not.toBe(deriveOAuthTenantId(keyFor(shop.shopId)));
      const res = await provision(shop);
      expect(res).toMatchObject({ tenantId: legacy.tenantId, created: false });
    });

    it("refuses to hand a shop domain to a different shop id", async () => {
      const victim = newShop();
      const { tenantId } = await provision(victim);
      const attacker = newShop();
      const res = await shell("provision", {
        shopDomain: victim.shopDomain,
        shopId: attacker.shopId,
        scopes: ["read_products"],
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "shop_claimed_by_other_tenant" });
      expect(await tenantRow(deriveOAuthTenantId(keyFor(attacker.shopId)))).toEqual({
        tenant: undefined,
        connection: undefined,
      });
      expect((await tenantRow(tenantId)).connection?.status).toBe("active");
    });

    it("refuses when the domain's active shop is a different shop even after the claimant exists", async () => {
      const a = newShop();
      const b = newShop();
      await provision(a);
      const { tenantId: bTenant } = await provision(b);
      // b's tenant now asks for a's domain: the active claimant differs and is not b's shop.
      const res = await shell("provision", {
        shopDomain: a.shopDomain,
        shopId: b.shopId,
        scopes: [],
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "shop_claimed_by_other_tenant" });
      expect((await tenantRow(bTenant)).connection?.shop_domain).toBe(b.shopDomain);
    });
  });

  describe("uninstall and reinstall", () => {
    it("uninstalls, cuts off the Admin session at once, and reinstalls cleanly", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop);
      expect((await admin(shop.shopDomain, "GET", "/v1/config/export")).status).toBe(200);

      const res = await shell("uninstall", shop);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "uninstalled", tenantId });
      const after = await tenantRow(tenantId);
      expect(after.tenant?.status).toBe("uninstalled");
      expect(after.connection?.status).toBe("disconnected");
      expect(after.connection?.uninstalled_at).toBeInstanceOf(Date);
      const denied = await admin(shop.shopDomain, "GET", "/v1/config/export");
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: "forbidden" });

      // A repeated delivery still finds the derived tenant.
      expect(await (await shell("uninstall", shop)).json()).toEqual({
        status: "uninstalled",
        tenantId,
      });

      const reinstall = await provision(shop);
      expect(reinstall).toMatchObject({ tenantId, created: false, status: "active" });
      expect((await tenantRow(tenantId)).connection?.status).toBe("active");
      expect((await admin(shop.shopDomain, "GET", "/v1/config/export")).status).toBe(200);
    });

    it("skips a shop Convert never provisioned", async () => {
      const res = await shell("uninstall", newShop());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "skipped_unknown_tenant" });
    });

    it("invalidates the tenant's active and snapshot caches", async () => {
      const activeTenants = { invalidate: vi.fn() };
      const snapshotCache = { invalidateTenant: vi.fn() };
      const bridge = new Hono();
      bridge.route(
        PREFIX,
        shopifyShellBridgeRoutes({
          pool: h.db.pool,
          secret: SHELL_SECRET,
          activeTenants,
          snapshotCache,
        }),
      );
      const send = async (route: string, body: unknown) => {
        const request = shellRequest(route, body);
        const res = await bridge.request(request.path, request.init);
        expect(res.status).toBe(200);
        return (await res.json()) as { tenantId: string };
      };
      const shop = newShop();
      const { tenantId } = await send("provision", { ...shop, scopes: [] });
      await send("uninstall", shop);
      await send("redact-shop", { ...shop, confirmedNotLive: false });
      expect(activeTenants.invalidate.mock.calls).toEqual([[tenantId], [tenantId], [tenantId]]);
      expect(snapshotCache.invalidateTenant.mock.calls).toEqual([
        [tenantId],
        [tenantId],
        [tenantId],
      ]);
    });
  });

  async function seedOrder(tenantId: string, orderKey: string): Promise<void> {
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.survey_responses (tenant_id, survey_key, order_id, selected_option_key)
         values ($1, 'srv', $2, 'opt')`,
        [tenantId, orderKey],
      );
      await client.query(
        "insert into convert.survey_impressions (tenant_id, survey_key, order_id) values ($1, 'srv', $2)",
        [tenantId, orderKey],
      );
      await client.query(
        `insert into convert.experiment_exposures
           (tenant_id, experiment_key, variant_key, subject_token_hash, slot, order_id)
         values ($1, 'exp', 'a', $2, 'slot', $2)`,
        [tenantId, orderKey],
      );
      await client.query(
        `insert into convert.order_receipts (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, $2, '[]', 100, 'USD', now())`,
        [tenantId, orderKey],
      );
    });
  }

  async function seedHostedSubmission(
    tenantId: string,
    jti: string,
    orderKey: string,
    status: "claimed" | "stored",
  ): Promise<void> {
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.hosted_survey_submissions
           (tenant_id, token_jti, survey_key, order_id, status, answer_json)
         values ($1, $2, 'srv', $3, $4, $5::jsonb)`,
        [tenantId, jti, orderKey, status, status === "stored" ? '{"optionKey":"opt"}' : null],
      );
    });
  }

  const ORDER_TABLES = [
    "survey_responses",
    "survey_impressions",
    "experiment_exposures",
    "order_receipts",
  ] as const;

  async function counts(tenantId: string): Promise<Record<string, number>> {
    return withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const out: Record<string, number> = {};
      for (const table of [...ORDER_TABLES, "host_connections"]) {
        const res = await client.query<{ n: number }>(
          `select count(*)::int as n from convert.${table} where tenant_id = $1`,
          [tenantId],
        );
        out[table] = res.rows[0]!.n;
      }
      return out;
    });
  }

  describe("redact-shop", () => {
    it("refuses an active shop unless the caller confirms it is not live", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop);
      await seedOrder(tenantId, "gid://shopify/Order/5001");
      const before = await counts(tenantId);
      const res = await shell("redact-shop", { ...shop, confirmedNotLive: false });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "shop_is_active" });
      expect(await counts(tenantId)).toEqual(before);
      expect((await tenantRow(tenantId)).tenant?.status).toBe("active");
    });

    it("purges an uninstalled shop, keeps its key, and allows a clean reinstall", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop, { displayName: "To Redact" });
      await seedOrder(tenantId, "gid://shopify/Order/6001");
      expect((await shell("uninstall", shop)).status).toBe(200);
      const res = await shell("redact-shop", { ...shop, confirmedNotLive: false });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "redacted", tenantId });
      expect(await counts(tenantId)).toEqual({
        survey_responses: 0,
        survey_impressions: 0,
        experiment_exposures: 0,
        order_receipts: 0,
        host_connections: 0,
      });
      expect((await tenantRow(tenantId)).tenant).toEqual({
        tenant_key: `shop:shopify:shopify:${shop.shopId}`,
        status: "uninstalled",
        shop_id: null,
        display_name: "",
        deployment: "shopify",
      });
      // A redelivered shop/redact finds the same tenant through its key and changes nothing.
      expect(
        await (await shell("redact-shop", { ...shop, confirmedNotLive: false })).json(),
      ).toEqual({ status: "redacted", tenantId });
      const reinstall = await provision(shop);
      expect(reinstall).toMatchObject({ tenantId, created: false });
      expect((await tenantRow(tenantId)).tenant).toMatchObject({
        status: "active",
        shop_id: shop.shopId,
      });
      expect((await admin(shop.shopDomain, "GET", "/v1/config/export")).status).toBe(200);
    });

    it("purges an active shop when the caller confirms it is not live", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop);
      await seedOrder(tenantId, "gid://shopify/Order/7001");
      const res = await shell("redact-shop", { ...shop, confirmedNotLive: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "redacted", tenantId });
      expect((await counts(tenantId)).order_receipts).toBe(0);
      expect((await tenantRow(tenantId)).tenant?.status).toBe("uninstalled");
      expect((await admin(shop.shopDomain, "GET", "/v1/config/export")).status).toBe(403);
    });

    it("skips an unknown shop", async () => {
      const res = await shell("redact-shop", { ...newShop(), confirmedNotLive: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "skipped_unknown_tenant" });
    });
  });

  describe("redact-customer", () => {
    // Both above 2^53: a lossy JSON number would round them to a neighbouring order.
    const GID_ORDER = "9007199254740993";
    const LEGACY_ORDER = "9007199254740995";

    it("erases order-linked rows under both key forms, losslessly, and is idempotent", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop);
      await seedOrder(tenantId, `gid://shopify/Order/${GID_ORDER}`);
      await seedOrder(tenantId, LEGACY_ORDER);
      // Neighbours a rounded id would hit must survive.
      await seedOrder(tenantId, "gid://shopify/Order/9007199254740992");
      await seedOrder(tenantId, "9007199254740996");

      const res = await shell("redact-customer", {
        ...shop,
        ordersToRedact: [GID_ORDER, `gid://shopify/Order/${LEGACY_ORDER}`, "not-an-order"],
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "redacted", tenantId, deletedRows: 8 });
      expect(await counts(tenantId)).toMatchObject({
        survey_responses: 2,
        survey_impressions: 2,
        experiment_exposures: 2,
        order_receipts: 2,
      });

      const again = await shell("redact-customer", { ...shop, ordersToRedact: [GID_ORDER] });
      expect(await again.json()).toEqual({ status: "redacted", tenantId, deletedRows: 0 });
    });

    it("skips an unknown shop whatever orders it names", async () => {
      for (const ordersToRedact of [["123"], ["", "nope"], []]) {
        const res = await shell("redact-customer", { ...newShop(), ordersToRedact });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: "skipped_unknown_tenant", deletedRows: 0 });
      }
    });

    it("deletes nothing for a known shop with no usable order keys", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop);
      await seedOrder(tenantId, "gid://shopify/Order/7001");
      const before = await counts(tenantId);
      for (const ordersToRedact of [[], ["", "nope"]]) {
        const res = await shell("redact-customer", { ...shop, ordersToRedact });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: "redacted", tenantId, deletedRows: 0 });
      }
      expect(await counts(tenantId)).toEqual(before);
    });

    it("erases rows from every 1,000-key batch", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop);
      // 501 numeric ids normalize to 1,002 keys: batch 1 holds keys 0-999, batch 2 keys 1,000-1,001.
      const orders = Array.from({ length: 501 }, (_, i) => String(8_000_001 + i));
      const first = orders[0]!;
      const last = orders[500]!;
      await seedOrder(tenantId, `gid://shopify/Order/${first}`);
      await seedOrder(tenantId, last);
      await seedOrder(tenantId, "gid://shopify/Order/9000001");

      const res = await shell("redact-customer", { ...shop, ordersToRedact: orders });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "redacted", tenantId, deletedRows: 8 });

      const remaining = await withTenantTransaction(h.db.pool, tenantId, async (client) => {
        const out: Record<string, string[]> = {};
        for (const table of ORDER_TABLES) {
          const rows = await client.query<{ order_id: string }>(
            `select order_id from convert.${table} where tenant_id = $1 order by order_id`,
            [tenantId],
          );
          out[table] = rows.rows.map((row) => row.order_id);
        }
        return out;
      });
      for (const table of ORDER_TABLES) {
        expect(remaining[table]).toEqual(["gid://shopify/Order/9000001"]);
      }
    });

    it("refuses more than 10,000 orders or an over-long id", async () => {
      const shop = newShop();
      expect(
        (await shell("redact-customer", { ...shop, ordersToRedact: ["1".repeat(129)] })).status,
      ).toBe(400);
      expect(
        (
          await shell("redact-customer", {
            ...shop,
            ordersToRedact: Array.from({ length: 10_001 }, () => "1"),
          })
        ).status,
      ).toBe(400);
    });
  });

  describe("data-request", () => {
    const GID_ORDER = "9007199254740993";
    const LEGACY_ORDER = "9007199254740995";

    it("exports only the requested shopper's order-linked records under strict RLS, excludes neighbors and other shops, and returns empty after redact-customer", async () => {
      const shop = newShop();
      const otherShop = newShop();
      const { tenantId } = await provision(shop);
      const { tenantId: otherTenantId } = await provision(otherShop);

      await seedOrder(tenantId, `gid://shopify/Order/${GID_ORDER}`);
      await seedOrder(tenantId, LEGACY_ORDER);
      await seedOrder(tenantId, "gid://shopify/Order/9007199254740992");
      await seedOrder(otherTenantId, `gid://shopify/Order/${GID_ORDER}`);
      await seedHostedSubmission(tenantId, "jti-requested", LEGACY_ORDER, "stored");
      await seedHostedSubmission(tenantId, "jti-claimed", LEGACY_ORDER, "claimed");
      await seedHostedSubmission(
        tenantId,
        "jti-neighbor",
        "gid://shopify/Order/9007199254740992",
        "stored",
      );
      await seedHostedSubmission(otherTenantId, "jti-other-shop", LEGACY_ORDER, "stored");

      const res = await shell("data-request", {
        ...shop,
        ordersRequested: [GID_ORDER, `gid://shopify/Order/${LEGACY_ORDER}`],
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        tenantId: string;
        orderReceipts: Array<{ orderId: string }>;
        surveyResponses: Array<{ orderId: string }>;
        surveyImpressions: Array<{ orderId: string }>;
        experimentExposures: Array<{ orderId: string }>;
        hostedSurveySubmissions: Array<{ orderId: string; surveyKey: string; answer: unknown }>;
      };
      expect(body.status).toBe("ok");
      expect(body.hostedSurveySubmissions).toEqual([
        expect.objectContaining({
          orderId: LEGACY_ORDER,
          surveyKey: "srv",
          answer: { optionKey: "opt" },
        }),
      ]);
      expect(body.tenantId).toBe(tenantId);
      const sortIds = (rows: Array<{ orderId: string }>) => rows.map((r) => r.orderId).sort();
      expect(sortIds(body.orderReceipts)).toEqual([
        LEGACY_ORDER,
        `gid://shopify/Order/${GID_ORDER}`,
      ]);
      expect(sortIds(body.surveyResponses)).toEqual([
        LEGACY_ORDER,
        `gid://shopify/Order/${GID_ORDER}`,
      ]);
      expect(sortIds(body.surveyImpressions)).toEqual([
        LEGACY_ORDER,
        `gid://shopify/Order/${GID_ORDER}`,
      ]);
      expect(sortIds(body.experimentExposures)).toEqual([
        LEGACY_ORDER,
        `gid://shopify/Order/${GID_ORDER}`,
      ]);

      // Unknown shop returns skipped_unknown_tenant with empty arrays.
      const unknownRes = await shell("data-request", {
        ...newShop(),
        ordersRequested: [GID_ORDER],
      });
      expect(unknownRes.status).toBe(200);
      expect(await unknownRes.json()).toMatchObject({
        status: "skipped_unknown_tenant",
        orderReceipts: [],
        surveyResponses: [],
      });

      // After redact-customer, a subsequent data-request returns empty arrays.
      await shell("redact-customer", {
        ...shop,
        ordersToRedact: [GID_ORDER, LEGACY_ORDER],
      });
      const afterRedact = await shell("data-request", {
        ...shop,
        ordersRequested: [GID_ORDER, LEGACY_ORDER],
      });
      expect(afterRedact.status).toBe(200);
      expect(await afterRedact.json()).toMatchObject({
        status: "ok",
        tenantId,
        orderReceipts: [],
        surveyResponses: [],
        surveyImpressions: [],
        experimentExposures: [],
        hostedSurveySubmissions: [],
      });
    });

    it("refuses malformed requests and >10,000 orders", async () => {
      const shop = newShop();
      expect(
        (await shell("data-request", { ...shop, ordersRequested: ["1".repeat(129)] })).status,
      ).toBe(400);
      expect(
        (
          await shell("data-request", {
            ...shop,
            ordersRequested: Array.from({ length: 10_001 }, () => "1"),
          })
        ).status,
      ).toBe(400);
    });
  });

  /** The shop's exported profile parses, plans valid and applies: what the Admin Studio needs. */
  async function expectAppliableProfile(shopDomain: string, tenantId: string): Promise<void> {
    const exported = await admin(shopDomain, "GET", "/v1/config/export");
    expect(exported.status).toBe(200);
    const config = (await exported.json()) as {
      tenantId: string;
      profile: { host: { adapter: string; deployment: string } };
      version: number;
      digest: string;
    };
    expect(config.tenantId).toBe(tenantId);
    expect(config.profile.host).toMatchObject({ adapter: "shopify", deployment: "shopify" });
    const parsed = parseConvertProfile(config.profile);
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    expect((await admin(shopDomain, "GET", "/v1/config/export?format=v1")).status).toBe(200);
    const plan = await admin(shopDomain, "POST", "/v1/config/plan", { profile: config.profile });
    expect(plan.status).toBe(200);
    expect(((await plan.json()) as { plan: { valid: boolean } }).plan.valid).toBe(true);
    const applied = await admin(shopDomain, "PUT", "/v1/config/apply", {
      profile: config.profile,
      expectedVersion: config.version,
      expectedDigest: config.digest,
    });
    expect(applied.status).toBe(200);
  }

  /**
   * Seeds a Managed Install tenant as PR #62 created it, on the legacy `default` deployment, optionally with a
   * `default` connection in the given status.
   */
  async function seedLegacyManaged(
    shopDomain: string,
    status: "active" | "uninstalled",
    connection?: "active" | "disconnected",
    metadata: Partial<ConnectionMetadata> = {},
  ): Promise<string> {
    const tenantId = managedShopifyTenantId(shopDomain);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.tenants (tenant_id, tenant_key, host, deployment, display_name, status)
         values ($1, $2, 'shopify', 'default', $3, $4)`,
        [tenantId, `shopify:default:${shopDomain}`, shopDomain, status],
      );
    });
    if (connection !== undefined) {
      await seedConnection(tenantId, shopDomain, "default", connection, metadata);
    }
    return tenantId;
  }

  interface ConnectionMetadata {
    scopes: string[];
    secret_slot_ref: string | null;
    webhook_secret_slot_ref: string | null;
    checkout_block_provider_id: string | null;
  }

  async function seedConnection(
    tenantId: string,
    shopDomain: string,
    deployment: string,
    status: "active" | "disconnected",
    metadata: Partial<ConnectionMetadata> = {},
  ): Promise<void> {
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        `insert into convert.host_connections
           (tenant_id, host, deployment, shop_domain, api_version, scopes, status, installed_at, uninstalled_at,
            secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id)
         values ($1, 'shopify', $3, $2, '2026-10', $5, $4, now(),
                 case when $4 = 'disconnected' then now() end, $6, $7, $8)`,
        [
          tenantId,
          shopDomain,
          deployment,
          status,
          metadata.scopes ?? [],
          metadata.secret_slot_ref ?? null,
          metadata.webhook_secret_slot_ref ?? null,
          metadata.checkout_block_provider_id ?? null,
        ],
      ),
    );
  }

  async function connectionMetadata(tenantId: string) {
    return withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const res = await client.query<ConnectionMetadata & { deployment: string; status: string }>(
        `select deployment, status, scopes, secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id
           from convert.host_connections where tenant_id = $1 order by deployment`,
        [tenantId],
      );
      return res.rows;
    });
  }

  const LEGACY_METADATA: ConnectionMetadata = {
    scopes: ["read_products", "read_orders"],
    secret_slot_ref: "doppler:convert/prd:LEGACY_SHOPIFY_TOKEN",
    webhook_secret_slot_ref: "doppler:convert/prd:LEGACY_SHOPIFY_WEBHOOK",
    checkout_block_provider_id: "legacy-checkout-block",
  };

  describe("Managed Install tenants (ensureManagedShopifyTenant)", () => {
    it("binds, redacts, uninstalls and purges a first-visit Managed Install tenant in place", async () => {
      const shop = newShop();
      const managedId = managedShopifyTenantId(shop.shopDomain);
      expect(await ensureManagedShopifyTenant(h.db.pool, shop.shopDomain)).toBe(managedId);
      expect((await tenantRow(managedId)).tenant).toMatchObject({
        tenant_key: `shopify:default:${shop.shopDomain}`,
        deployment: "shopify",
        shop_id: null,
        status: "active",
      });
      await expectAppliableProfile(shop.shopDomain, managedId);

      const res = await shell("provision", { ...shop, scopes: ["read_products", "write_orders"] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: "active",
        tenantId: managedId,
        shopDomain: shop.shopDomain,
        created: false,
      });
      expect((await tenantRow(managedId)).tenant).toMatchObject({
        tenant_key: `shopify:default:${shop.shopDomain}`,
        deployment: "shopify",
        shop_id: shop.shopId,
        status: "active",
      });
      expect(await connections(managedId)).toEqual([
        { deployment: "shopify", status: "active", scopes: ["read_products", "write_orders"] },
      ]);
      // No second tenant under the derived id.
      expect((await tenantRow(deriveOAuthTenantId(keyFor(shop.shopId)))).tenant).toBeUndefined();
      await expectAppliableProfile(shop.shopDomain, managedId);

      // Another shop id may not take this domain.
      const hijack = await shell("provision", {
        shopDomain: shop.shopDomain,
        shopId: newShop().shopId,
        scopes: ["read_products"],
      });
      expect(hijack.status).toBe(409);
      expect(await hijack.json()).toEqual({ error: "shop_claimed_by_other_tenant" });
      expect((await tenantRow(managedId)).tenant?.shop_id).toBe(shop.shopId);

      await seedOrder(managedId, "gid://shopify/Order/9100001");
      await seedOrder(managedId, "gid://shopify/Order/9100002");
      const redacted = await shell("redact-customer", { ...shop, ordersToRedact: ["9100001"] });
      expect(redacted.status).toBe(200);
      const redactedBody = (await redacted.json()) as { tenantId: string; deletedRows: number };
      expect(redactedBody.tenantId).toBe(managedId);
      expect(redactedBody.deletedRows).toBeGreaterThan(0);

      const uninstalled = await shell("uninstall", shop);
      expect(uninstalled.status).toBe(200);
      expect(await uninstalled.json()).toEqual({ status: "uninstalled", tenantId: managedId });
      expect((await tenantRow(managedId)).tenant?.status).toBe("uninstalled");
      expect(await connections(managedId)).toMatchObject([
        { deployment: "shopify", status: "disconnected" },
      ]);
      expect((await admin(shop.shopDomain, "GET", "/v1/config/export")).status).toBe(403);

      // Found again through the Managed Install id once the domain has no active tenant.
      const purged = await shell("redact-shop", { ...shop, confirmedNotLive: false });
      expect(purged.status).toBe(200);
      expect(await purged.json()).toEqual({ status: "redacted", tenantId: managedId });
      expect(await counts(managedId)).toEqual({
        survey_responses: 0,
        survey_impressions: 0,
        experiment_exposures: 0,
        order_receipts: 0,
        host_connections: 0,
      });
      expect((await tenantRow(managedId)).tenant).toEqual({
        tenant_key: `shopify:default:${shop.shopDomain}`,
        status: "uninstalled",
        shop_id: null,
        display_name: "",
        deployment: "shopify",
      });

      // A reinstall reuses the Managed Install tenant on its own deployment.
      expect(await provision(shop)).toMatchObject({ tenantId: managedId, created: false });
      expect(await connections(managedId)).toMatchObject([
        { deployment: "shopify", status: "active" },
      ]);
      expect((await tenantRow(deriveOAuthTenantId(keyFor(shop.shopId)))).tenant).toBeUndefined();
    });

    it("refuses another shop id for an uninstalled Managed Install tenant bound to its shop", async () => {
      const shop = newShop();
      const managedId = managedShopifyTenantId(shop.shopDomain);
      await ensureManagedShopifyTenant(h.db.pool, shop.shopDomain);
      await provision(shop);
      expect((await shell("uninstall", shop)).status).toBe(200);

      const other = { shopDomain: shop.shopDomain, shopId: newShop().shopId };
      const res = await shell("provision", { ...other, scopes: ["read_products"] });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "shop_claimed_by_other_tenant" });
      expect(await (await shell("uninstall", other)).json()).toEqual({
        status: "skipped_unknown_tenant",
      });
      expect((await tenantRow(deriveOAuthTenantId(keyFor(other.shopId)))).tenant).toBeUndefined();
      expect((await tenantRow(managedId)).tenant).toMatchObject({
        status: "uninstalled",
        shop_id: shop.shopId,
      });
    });

    it("refuses a shop with its own derived tenant on another shop's uninstalled Managed Install domain", async () => {
      const a = newShop();
      const managedId = managedShopifyTenantId(a.shopDomain);
      await ensureManagedShopifyTenant(h.db.pool, a.shopDomain);
      await provision(a);
      expect((await shell("uninstall", a)).status).toBe(200);

      const b = newShop();
      const bTenant = (await provision(b)).tenantId;
      expect(bTenant).toBe(deriveOAuthTenantId(keyFor(b.shopId)));
      const bBefore = await tenantRow(bTenant);
      const shopABefore = await tenantRow(managedId);
      const shopAConnsBefore = await connections(managedId);

      const res = await shell("provision", {
        shopDomain: a.shopDomain,
        shopId: b.shopId,
        scopes: ["read_products"],
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "shop_claimed_by_other_tenant" });
      expect(await tenantRow(bTenant)).toEqual(bBefore);
      expect(bBefore.connection).toMatchObject({ status: "active", shop_domain: b.shopDomain });
      expect(await tenantRow(managedId)).toEqual(shopABefore);
      expect(await connections(managedId)).toEqual(shopAConnsBefore);
      expect(shopABefore.tenant).toMatchObject({ status: "uninstalled", shop_id: a.shopId });
      expect(shopABefore.connection).toMatchObject({
        status: "disconnected",
        shop_domain: a.shopDomain,
      });
      expect(shopAConnsBefore).toHaveLength(1);
    });
  });
  describe("legacy Managed Install tenants on the default deployment", () => {
    it("adopts an active legacy row in place and moves tenant and connection onto shopify", async () => {
      const shop = newShop();
      const managedId = await seedLegacyManaged(shop.shopDomain, "active", "active");
      // The broken pre-fix state: Admin Studio cannot parse this profile.
      const before = (await (await admin(shop.shopDomain, "GET", "/v1/config/export")).json()) as {
        profile: unknown;
      };
      expect(parseConvertProfile(before.profile).ok).toBe(false);

      const res = await shell("provision", { ...shop, scopes: ["read_products", "write_orders"] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: "active",
        tenantId: managedId,
        shopDomain: shop.shopDomain,
        created: false,
      });
      expect((await tenantRow(managedId)).tenant).toMatchObject({
        tenant_key: `shopify:default:${shop.shopDomain}`,
        deployment: "shopify",
        shop_id: shop.shopId,
        status: "active",
      });
      expect(await connections(managedId)).toEqual([
        { deployment: "shopify", status: "active", scopes: ["read_products", "write_orders"] },
      ]);
      expect((await tenantRow(deriveOAuthTenantId(keyFor(shop.shopId)))).tenant).toBeUndefined();
      await expectAppliableProfile(shop.shopDomain, managedId);
    });

    it("refuses a legacy uninstalled row whose receipts outlived its connection", async () => {
      const shop = newShop();
      const managedId = await seedLegacyManaged(shop.shopDomain, "uninstalled");
      await seedOrder(managedId, "gid://shopify/Order/9200001");

      expect(await ensureManagedShopifyTenant(h.db.pool, shop.shopDomain)).toBeNull();
      const res = await shell("provision", { ...shop, scopes: ["read_products"] });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "redaction_incomplete" });
      expect((await tenantRow(managedId)).tenant).toMatchObject({
        deployment: "default",
        status: "uninstalled",
        shop_id: null,
      });
      expect(await connections(managedId)).toEqual([]);
    });

    it("reactivates a legacy uninstalled row with a disconnected default connection onto shopify", async () => {
      const viaEnsure = newShop();
      const ensuredId = await seedLegacyManaged(
        viaEnsure.shopDomain,
        "uninstalled",
        "disconnected",
      );
      await seedOrder(ensuredId, "gid://shopify/Order/9300001");
      expect(await ensureManagedShopifyTenant(h.db.pool, viaEnsure.shopDomain)).toBe(ensuredId);
      expect((await tenantRow(ensuredId)).tenant).toMatchObject({
        deployment: "shopify",
        status: "active",
      });
      expect(await connections(ensuredId)).toEqual([
        { deployment: "shopify", status: "active", scopes: [] },
      ]);
      await expectAppliableProfile(viaEnsure.shopDomain, ensuredId);

      const viaBridge = newShop();
      const bridgedId = await seedLegacyManaged(
        viaBridge.shopDomain,
        "uninstalled",
        "disconnected",
      );
      await seedOrder(bridgedId, "gid://shopify/Order/9300002");
      expect(await provision(viaBridge)).toMatchObject({ tenantId: bridgedId, created: false });
      expect((await tenantRow(bridgedId)).tenant).toMatchObject({
        deployment: "shopify",
        status: "active",
        shop_id: viaBridge.shopId,
      });
      expect(await connections(bridgedId)).toEqual([
        { deployment: "shopify", status: "active", scopes: ["read_products"] },
      ]);
      await expectAppliableProfile(viaBridge.shopDomain, bridgedId);
    });

    it("moves a legacy row with no active connection onto shopify on first visit", async () => {
      const shop = newShop();
      const managedId = await seedLegacyManaged(shop.shopDomain, "active");
      expect(await ensureManagedShopifyTenant(h.db.pool, shop.shopDomain)).toBe(managedId);
      expect((await tenantRow(managedId)).tenant?.deployment).toBe("shopify");
      expect(await connections(managedId)).toEqual([
        { deployment: "shopify", status: "active", scopes: [] },
      ]);
    });

    it("uninstalls and redacts a legacy row without a provision first", async () => {
      const shop = newShop();
      const managedId = await seedLegacyManaged(shop.shopDomain, "active", "active");
      await seedOrder(managedId, "gid://shopify/Order/9400001");

      const uninstalled = await shell("uninstall", shop);
      expect(uninstalled.status).toBe(200);
      expect(await uninstalled.json()).toEqual({ status: "uninstalled", tenantId: managedId });
      expect(await connections(managedId)).toMatchObject([
        { deployment: "default", status: "disconnected" },
      ]);

      const purged = await shell("redact-shop", { ...shop, confirmedNotLive: false });
      expect(purged.status).toBe(200);
      expect(await purged.json()).toEqual({ status: "redacted", tenantId: managedId });
      expect(await counts(managedId)).toEqual({
        survey_responses: 0,
        survey_impressions: 0,
        experiment_exposures: 0,
        order_receipts: 0,
        host_connections: 0,
      });
      expect((await tenantRow(managedId)).tenant).toMatchObject({
        tenant_key: `shopify:default:${shop.shopDomain}`,
        status: "uninstalled",
        deployment: "default",
      });

      // The redacted legacy row reinstalls cleanly onto shopify.
      expect(await provision(shop)).toMatchObject({ tenantId: managedId, created: false });
      expect((await tenantRow(managedId)).tenant?.deployment).toBe("shopify");
      expect(await connections(managedId)).toMatchObject([
        { deployment: "shopify", status: "active" },
      ]);
    });

    it("keeps a legacy connection's slot refs and provider id when provision moves it onto shopify", async () => {
      const shop = newShop();
      const managedId = await seedLegacyManaged(
        shop.shopDomain,
        "active",
        "active",
        LEGACY_METADATA,
      );

      const res = await shell("provision", { ...shop, scopes: ["write_orders"] });
      expect(res.status).toBe(200);
      expect((await tenantRow(managedId)).tenant?.deployment).toBe("shopify");
      expect(await connectionMetadata(managedId)).toEqual([
        { ...LEGACY_METADATA, deployment: "shopify", status: "active", scopes: ["write_orders"] },
      ]);

      const exported = await admin(shop.shopDomain, "GET", "/v1/config/export");
      expect(exported.status).toBe(200);
      const config = (await exported.json()) as {
        profile: { host: Record<string, unknown> };
      };
      expect(config.profile.host).toMatchObject({
        deployment: "shopify",
        scopes: ["write_orders"],
        secretSlotRef: LEGACY_METADATA.secret_slot_ref,
        webhookSecretSlotRef: LEGACY_METADATA.webhook_secret_slot_ref,
        checkoutBlockProviderId: LEGACY_METADATA.checkout_block_provider_id,
      });
      await expectAppliableProfile(shop.shopDomain, managedId);
    });

    it("keeps all four legacy connection fields when ensureManagedShopifyTenant moves an uninstalled row", async () => {
      const shop = newShop();
      const managedId = await seedLegacyManaged(
        shop.shopDomain,
        "uninstalled",
        "disconnected",
        LEGACY_METADATA,
      );
      expect(await ensureManagedShopifyTenant(h.db.pool, shop.shopDomain)).toBe(managedId);
      expect((await tenantRow(managedId)).tenant).toMatchObject({
        deployment: "shopify",
        status: "active",
      });
      expect(await connectionMetadata(managedId)).toEqual([
        { ...LEGACY_METADATA, deployment: "shopify", status: "active" },
      ]);
      await expectAppliableProfile(shop.shopDomain, managedId);
    });

    it("prefers an existing shopify connection's bound fields and fills only its gaps from the legacy row", async () => {
      const destination: Partial<ConnectionMetadata> = {
        scopes: ["read_customers"],
        secret_slot_ref: "doppler:convert/prd:SHOPIFY_TOKEN",
      };
      const legacy: Partial<ConnectionMetadata> = {
        scopes: ["read_products"],
        secret_slot_ref: "doppler:convert/prd:LEGACY_SHOPIFY_TOKEN",
        webhook_secret_slot_ref: "doppler:convert/prd:LEGACY_SHOPIFY_WEBHOOK",
      };
      const expected = {
        secret_slot_ref: destination.secret_slot_ref,
        webhook_secret_slot_ref: legacy.webhook_secret_slot_ref,
        checkout_block_provider_id: null,
      };

      const viaEnsure = newShop();
      const ensuredId = await seedLegacyManaged(
        viaEnsure.shopDomain,
        "uninstalled",
        "disconnected",
        legacy,
      );
      await seedConnection(ensuredId, viaEnsure.shopDomain, "shopify", "disconnected", destination);
      expect(await ensureManagedShopifyTenant(h.db.pool, viaEnsure.shopDomain)).toBe(ensuredId);
      expect(await connectionMetadata(ensuredId)).toEqual([
        { ...expected, deployment: "shopify", status: "active", scopes: ["read_customers"] },
      ]);

      const viaBridge = newShop();
      const bridgedId = await seedLegacyManaged(
        viaBridge.shopDomain,
        "uninstalled",
        "disconnected",
        legacy,
      );
      await seedConnection(bridgedId, viaBridge.shopDomain, "shopify", "disconnected", destination);
      expect(await provision(viaBridge)).toMatchObject({ tenantId: bridgedId, created: false });
      expect(await connectionMetadata(bridgedId)).toEqual([
        { ...expected, deployment: "shopify", status: "active", scopes: ["read_products"] },
      ]);
    });
  });

  describe("order-event", () => {
    const sampleOrderJson = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        id: 550011223344,
        admin_graphql_api_id: "gid://shopify/Order/550011223344",
        cart_token: "cart-token-shell-order-1",
        checkout_token: "chk-token-shell-order-1",
        token: "ord-token-shell-order-1",
        subtotal_price: "79.50",
        currency: "USD",
        created_at: new Date(Date.now() + 1_000).toISOString(),
        customer: {
          id: 999888,
          email: "buyer-secret@example.com",
          phone: "+15550199999",
          first_name: "Private",
        },
        line_items: [
          { product_id: 1001, variant_id: 2001, quantity: 1 },
          { product_id: 1002, variant_id: 2002, quantity: 2 },
        ],
        ...overrides,
      });

    it("refuses unsigned, wrong-secret, tampered, replayed, and wrong-content-type order-event calls", async () => {
      const shop = newShop();
      await provision(shop);
      const payload = {
        ...shop,
        topic: "orders/paid",
        body: sampleOrderJson(),
      };

      const unsigned = await shell("order-event", payload, { signature: null });
      expect(unsigned.status).toBe(401);
      expect(await unsigned.json()).toEqual({ error: "invalid_signature" });

      const wrongSecret = await shell("order-event", payload, {
        secret: new Secret("wrong-shell-secret-0123456789abcdef"),
      });
      expect(wrongSecret.status).toBe(401);
      expect(await wrongSecret.json()).toEqual({ error: "invalid_signature" });

      const wrongPath = await shell("order-event", payload, { signPath: `${PREFIX}/provision` });
      expect(wrongPath.status).toBe(401);

      const badContentType = await shell("order-event", payload, { contentType: "text/plain" });
      expect(badContentType.status).toBe(415);

      const ts = nowSeconds();
      const n = nonce();
      const first = await shell("order-event", payload, { timestamp: ts, nonce: n });
      expect(first.status).toBe(200);
      const replay = await shell("order-event", payload, { timestamp: ts, nonce: n });
      expect(replay.status).toBe(401);
      expect(await replay.json()).toEqual({ error: "replayed_request" });
    });

    it("rejects malformed envelopes with 400 and oversized envelopes with 413 while accepting >64 KiB order webhooks", async () => {
      const shop = newShop();
      await provision(shop);
      for (const bad of [
        { ...shop, topic: "orders/updated", body: sampleOrderJson() },
        { ...shop, topic: "orders/paid", body: "" },
        { ...shop, topic: "orders/paid", body: sampleOrderJson(), extra: true },
        { shopDomain: shop.shopDomain, shopId: "not-numeric", topic: "orders/paid", body: "{}" },
      ]) {
        const res = await shell("order-event", bad);
        expect(res.status, JSON.stringify(bad)).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_request" });
      }

      // Real multi-item Shopify order webhooks routinely exceed the 64 KiB lifecycle cap, and a 1 MiB
      // escape-heavy inner payload expands up to ~2 MiB inside the JSON envelope (P2-04 boundary).
      const largeOrder = sampleOrderJson({
        id: 550011223345,
        admin_graphql_api_id: "gid://shopify/Order/550011223345",
        note: "x".repeat(MAX_SHOPIFY_SHELL_BODY_BYTES + 16 * 1024),
      });
      expect(Buffer.byteLength(largeOrder, "utf8")).toBeGreaterThan(MAX_SHOPIFY_SHELL_BODY_BYTES);
      const largeRes = await shell("order-event", {
        ...shop,
        topic: "orders/paid",
        body: largeOrder,
      });
      expect(largeRes.status).toBe(200);
      expect(await largeRes.json()).toMatchObject({ status: "processed" });

      const baseOrderBytes = Buffer.byteLength(
        sampleOrderJson({
          id: 550011223347,
          admin_graphql_api_id: "gid://shopify/Order/550011223347",
          note: "",
        }),
        "utf8",
      );
      // Fill with escaped quotes (\" inside inner JSON -> \\\" inside outer JSON envelope) up to ~1 MiB inner.
      const escapeCount = Math.floor(
        (MAX_SHOPIFY_SHELL_ORDER_PAYLOAD_BYTES - baseOrderBytes - 512) / 2,
      );
      const escapeHeavyOrder = sampleOrderJson({
        id: 550011223347,
        admin_graphql_api_id: "gid://shopify/Order/550011223347",
        note: '"'.repeat(escapeCount),
      });
      expect(Buffer.byteLength(escapeHeavyOrder, "utf8")).toBeGreaterThan(1024 * 1024 - 1024);
      expect(Buffer.byteLength(escapeHeavyOrder, "utf8")).toBeLessThanOrEqual(
        MAX_SHOPIFY_SHELL_ORDER_PAYLOAD_BYTES,
      );
      const escapePayload = { ...shop, topic: "orders/paid", body: escapeHeavyOrder };
      expect(Buffer.byteLength(JSON.stringify(escapePayload), "utf8")).toBeGreaterThan(
        1_536 * 1024,
      );
      expect(Buffer.byteLength(JSON.stringify(escapePayload), "utf8")).toBeLessThanOrEqual(
        MAX_SHOPIFY_SHELL_ORDER_EVENT_BODY_BYTES,
      );
      const escapeHeavyRes = await shell("order-event", escapePayload);
      expect(escapeHeavyRes.status).toBe(200);
      expect(await escapeHeavyRes.json()).toMatchObject({ status: "processed" });

      // Inner body exceeding 1 MiB (even if envelope stays under 2 MiB + 4 KiB) is refused with 400.
      const overInner = sampleOrderJson({
        id: 550011223348,
        admin_graphql_api_id: "gid://shopify/Order/550011223348",
        note: "a".repeat(MAX_SHOPIFY_SHELL_ORDER_PAYLOAD_BYTES),
      });
      expect(Buffer.byteLength(overInner, "utf8")).toBeGreaterThan(
        MAX_SHOPIFY_SHELL_ORDER_PAYLOAD_BYTES,
      );
      const overInnerRes = await shell("order-event", {
        ...shop,
        topic: "orders/paid",
        body: overInner,
      });
      expect(overInnerRes.status).toBe(400);
      expect(await overInnerRes.json()).toEqual({ error: "invalid_request" });

      const oversized = "x".repeat(MAX_SHOPIFY_SHELL_ORDER_EVENT_BODY_BYTES + 1024);
      const tooBig = await shell("order-event", {
        ...shop,
        topic: "orders/paid",
        body: oversized,
      });
      expect(tooBig.status).toBe(413);
      expect(await tooBig.json()).toEqual({ error: "payload_too_large" });
    });

    it("answers 503 when mounted directly without hostPort or subjectHashKey", async () => {
      const bare = new Hono();
      bare.route(
        PREFIX,
        shopifyShellBridgeRoutes({
          pool: h.db.pool,
          secret: SHELL_SECRET,
        }),
      );
      const req = shellRequest("order-event", {
        ...newShop(),
        topic: "orders/paid",
        body: sampleOrderJson(),
      });
      const res = await bare.request(req.path, req.init);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "order_event_not_configured" });
      expectSecured(res);
    });

    it("returns skipped_unknown_tenant for unprovisioned shops and skipped_inactive_tenant for uninstalled shops", async () => {
      const unknown = await shell("order-event", {
        ...newShop(),
        topic: "orders/paid",
        body: sampleOrderJson(),
      });
      expect(unknown.status).toBe(200);
      expect(await unknown.json()).toEqual({ status: "skipped_unknown_tenant" });

      const shop = newShop();
      const { tenantId } = await provision(shop);
      expect((await shell("uninstall", shop)).status).toBe(200);

      const inactive = await shell("order-event", {
        ...shop,
        topic: "orders/paid",
        body: sampleOrderJson({
          id: 550011223346,
          admin_graphql_api_id: "gid://shopify/Order/550011223346",
        }),
      });
      expect(inactive.status).toBe(200);
      expect(await inactive.json()).toEqual({ status: "skipped_inactive_tenant", tenantId });

      const receipts = await withTenantTransaction(h.db.pool, tenantId, async (client) => {
        const res = await client.query<{ c: string }>(
          "select count(*)::text as c from convert.order_receipts where tenant_id = $1",
          [tenantId],
        );
        return Number(res.rows[0]!.c);
      });
      expect(receipts).toBe(0);
    });

    it("records order_receipts, updates co-purchase edges, attributes experiment revenue, isolates tenants under FORCE RLS, and deduplicates retries", async () => {
      const shopA = newShop();
      const shopB = newShop();
      const { tenantId: tenantA } = await provision(shopA);
      const { tenantId: tenantB } = await provision(shopB);

      const cartToken = "cart-shell-attribution-777";
      await withTenantTransaction(h.db.pool, tenantA, async (client) => {
        await recordExposure(client, tenantA, {
          experimentKey: "exp_shell_checkout",
          experimentId: null,
          variantKey: "treatment",
          isHoldout: false,
          exposureHash: "exp-hash-shell-777",
          cartTokenHash: hashCartToken(SUBJECT_KEY, tenantA, cartToken),
          orderId: null,
          surface: "checkout",
          slot: "checkout_upsell",
          currencyCode: "USD",
          subtotalCents: 7950,
        });
      });

      const orderBody = sampleOrderJson({
        id: 550099887766,
        admin_graphql_api_id: "gid://shopify/Order/550099887766",
        cart_token: cartToken,
        subtotal_price: "79.50",
        currency: "USD",
      });

      const res = await shell("order-event", {
        ...shopA,
        topic: "orders/paid",
        body: orderBody,
        webhookId: "wh-shell-order-1",
      });
      expect(res.status).toBe(200);
      const responseText = await res.text();
      // Zero customer PII leaks into the bridge response.
      expect(responseText).not.toContain("buyer-secret@example.com");
      expect(responseText).not.toContain("+15550199999");
      expect(responseText).not.toContain("Private");
      expect(JSON.parse(responseText)).toEqual({
        status: "processed",
        tenantId: tenantA,
        edgesUpdated: 2,
        attributed: 1,
        rejectedClaims: 0,
      });

      // Verify PG18 FORCE RLS receipt, co-purchase edges, and attributed experiment revenue.
      const stateA = await withTenantTransaction(h.db.pool, tenantA, async (client) => {
        const receipt = await client.query<{
          order_id: string;
          subtotal_cents: string;
          currency_code: string;
          checkout_token: string | null;
          order_token: string | null;
        }>(
          `select order_id, subtotal_cents::text, currency_code, checkout_token, order_token
             from convert.order_receipts
            where tenant_id = $1`,
          [tenantA],
        );
        const edges = await client.query<{ c: string }>(
          "select count(*)::text as c from convert.copurchase_edges where tenant_id = $1",
          [tenantA],
        );
        const exposure = await client.query<{
          order_id: string | null;
          subtotal_cents: string | null;
          converted_at: Date | null;
        }>(
          `select order_id, subtotal_cents::text, converted_at
             from convert.experiment_exposures
            where tenant_id = $1 and experiment_key = 'exp_shell_checkout'`,
          [tenantA],
        );
        return {
          receipts: receipt.rows,
          edgeCount: Number(edges.rows[0]!.c),
          exposures: exposure.rows,
        };
      });
      expect(stateA.receipts).toEqual([
        {
          order_id: "gid://shopify/Order/550099887766",
          subtotal_cents: "7950",
          currency_code: "USD",
          checkout_token: "chk-token-shell-order-1",
          order_token: "ord-token-shell-order-1",
        },
      ]);
      expect(stateA.edgeCount).toBe(2);
      expect(stateA.exposures).toHaveLength(1);
      expect(stateA.exposures[0]?.order_id).toBe("gid://shopify/Order/550099887766");
      expect(stateA.exposures[0]?.subtotal_cents).toBe("7950");
      expect(stateA.exposures[0]?.converted_at).toBeInstanceOf(Date);

      // Tenant B sees zero rows under FORCE RLS.
      const stateB = await withTenantTransaction(h.db.pool, tenantB, async (client) => {
        const receipts = await client.query("select 1 from convert.order_receipts");
        const edges = await client.query("select 1 from convert.copurchase_edges");
        return { receipts: receipts.rowCount, edges: edges.rowCount };
      });
      expect(stateB).toEqual({ receipts: 0, edges: 0 });

      // Idempotent duplicate delivery (fresh nonce/timestamp, same order ID, even via orders/create).
      const dup = await shell("order-event", {
        ...shopA,
        topic: "orders/create",
        body: orderBody,
        webhookId: "wh-shell-order-2",
      });
      expect(dup.status).toBe(200);
      expect(await dup.json()).toEqual({ status: "duplicate", tenantId: tenantA });

      // Malformed inner order JSON returns 200 ignored_malformed rather than retrying forever.
      const malformed = await shell("order-event", {
        ...shopA,
        topic: "orders/paid",
        body: '{"id": 123, "missing_fields": true}',
      });
      expect(malformed.status).toBe(200);
      expect(await malformed.json()).toEqual({ status: "ignored_malformed", tenantId: tenantA });
    });

    it("never substitutes delivery time for a missing or malformed order timestamp", async () => {
      const shop = newShop();
      const { tenantId } = await provision(shop);
      for (const created_at of [undefined, "invalid", "2026-12-21T11:00:00"]) {
        const response = await shell("order-event", {
          ...shop,
          topic: "orders/paid",
          body: sampleOrderJson({ created_at }),
        });
        expect(await response.json()).toEqual({ status: "ignored_malformed", tenantId });
      }
      await withTenantTransaction(h.db.pool, tenantId, async (client) => {
        expect((await client.query("select 1 from convert.order_receipts")).rows).toEqual([]);
      });
    });

    it("verifies Shopify order ownership before consumption (drops foreign orders, returns retryable 503 when lookup unavailable)", async () => {
      const shopVictim = newShop();
      const { tenantId: victimTenant } = await provision(shopVictim);
      const victimCartToken = "cart-victim-cross-tenant-1";
      await withTenantTransaction(h.db.pool, victimTenant, async (client) => {
        await recordExposure(client, victimTenant, {
          experimentKey: "exp_victim_isolation",
          experimentId: null,
          variantKey: "treatment",
          isHoldout: false,
          exposureHash: "exp-hash-victim-1",
          cartTokenHash: hashCartToken(SUBJECT_KEY, victimTenant, victimCartToken),
          orderId: null,
          surface: "checkout",
          slot: "checkout_upsell",
          currencyCode: "USD",
          subtotalCents: 9900,
        });
      });

      const foreignOrderBody = sampleOrderJson({
        id: 550077777771,
        admin_graphql_api_id: "gid://shopify/Order/550077777771",
        cart_token: victimCartToken,
        subtotal_price: "99.00",
      });

      const ownershipSpy = vi.spyOn(h.hostPort, "confirmOrderOwnership");
      try {
        // 1. Foreign order (Shopify says not_found for victim shop): must NOT contaminate victim's receipts or attribution.
        ownershipSpy.mockResolvedValueOnce("not_found");
        const foreignRes = await shell("order-event", {
          ...shopVictim,
          topic: "orders/paid",
          body: foreignOrderBody,
        });
        expect(foreignRes.status).toBe(200);
        expect(await foreignRes.json()).toEqual({
          status: "ignored_foreign_order",
          tenantId: victimTenant,
        });
        expect(ownershipSpy).toHaveBeenCalledWith({
          tenantId: victimTenant,
          orderId: "gid://shopify/Order/550077777771",
        });

        // 2. Ownership lookup temporarily unavailable or throwing: retryable 503, zero rows written.
        ownershipSpy.mockResolvedValueOnce("unavailable");
        const unavailRes = await shell("order-event", {
          ...shopVictim,
          topic: "orders/paid",
          body: foreignOrderBody,
        });
        expect(unavailRes.status).toBe(503);
        expect(await unavailRes.json()).toEqual({ error: "order_ownership_unavailable" });

        ownershipSpy.mockRejectedValueOnce(new Error("boom"));
        const throwRes = await shell("order-event", {
          ...shopVictim,
          topic: "orders/paid",
          body: foreignOrderBody,
        });
        expect(throwRes.status).toBe(503);
        expect(await throwRes.json()).toEqual({ error: "order_ownership_unavailable" });

        // Verify zero cross-tenant contamination across all three rejected attempts.
        const untouched = await withTenantTransaction(h.db.pool, victimTenant, async (client) => {
          const receipts = await client.query(
            "select 1 from convert.order_receipts where tenant_id = $1",
            [victimTenant],
          );
          const edges = await client.query(
            "select 1 from convert.copurchase_edges where tenant_id = $1",
            [victimTenant],
          );
          const exp = await client.query<{ converted_at: Date | null }>(
            "select converted_at from convert.experiment_exposures where tenant_id = $1 and experiment_key = 'exp_victim_isolation'",
            [victimTenant],
          );
          return {
            receipts: receipts.rowCount,
            edges: edges.rowCount,
            convertedAt: exp.rows[0]?.converted_at,
          };
        });
        expect(untouched).toEqual({ receipts: 0, edges: 0, convertedAt: null });

        // 3. Once ownership is confirmed, the order is recorded and attributed cleanly.
        ownershipSpy.mockResolvedValueOnce("confirmed");
        const okRes = await shell("order-event", {
          ...shopVictim,
          topic: "orders/paid",
          body: foreignOrderBody,
        });
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({
          status: "processed",
          tenantId: victimTenant,
          edgesUpdated: 2,
          attributed: 1,
          rejectedClaims: 0,
        });
      } finally {
        ownershipSpy.mockRestore();
      }
    });

    it("NEW-P1-02: prevents delayed order replay from recreating receipts after customers/redact (both post-ingest and pre-emptive redaction)", async () => {
      const shopRedact = { shopDomain: "redact-tombstone.myshopify.com", shopId: "994411" };
      const provRes = await shell("provision", { ...shopRedact, scopes: ["read_orders"] });
      expect(provRes.status).toBe(200);
      const { tenantId: tId } = (await provRes.json()) as { tenantId: string };

      const existingOrderBody = sampleOrderJson({
        id: 770011223344,
        admin_graphql_api_id: "gid://shopify/Order/770011223344",
        subtotal_price: "55.00",
      });
      const delayedOrderBody = sampleOrderJson({
        id: 770011223355,
        admin_graphql_api_id: "gid://shopify/Order/770011223355",
        subtotal_price: "65.00",
      });

      // 1. Ingest existing order first, then redact BOTH the existing order AND a not-yet-arrived delayed order.
      const firstRes = await shell("order-event", {
        ...shopRedact,
        topic: "orders/paid",
        body: existingOrderBody,
      });
      expect(firstRes.status).toBe(200);
      expect(await firstRes.json()).toMatchObject({ status: "processed", tenantId: tId });

      const redactRes = await shell("redact-customer", {
        ...shopRedact,
        ordersToRedact: ["770011223344", "gid://shopify/Order/770011223355"],
      });
      expect(redactRes.status).toBe(200);

      // 2. Direct convert_app writes to convert.redacted_orders are refused; FORCE RLS isolates tenants.
      await expect(
        withTenantTransaction(h.db.pool, tId, (client) =>
          client.query(
            "insert into convert.redacted_orders (tenant_id, order_id_hash) values ($1, repeat('a', 64))",
            [tId],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // 3. Delayed replay of BOTH the previously ingested order and the pre-emptively redacted order are rejected cleanly.
      // v2 senders (sending x-archway-order-bridge-version: 2) receive the dedicated `ignored_redacted_order` status.
      const replayExisting = await shell(
        "order-event",
        {
          ...shopRedact,
          topic: "orders/paid",
          body: existingOrderBody,
        },
        { headers: { "x-archway-order-bridge-version": "2" } },
      );
      expect(replayExisting.status).toBe(200);
      expect(await replayExisting.json()).toEqual({
        status: "ignored_redacted_order",
        tenantId: tId,
      });

      const replayPreemptive = await shell(
        "order-event",
        {
          ...shopRedact,
          topic: "orders/paid",
          body: delayedOrderBody,
        },
        { headers: { "x-archway-order-bridge-version": "2" } },
      );
      expect(replayPreemptive.status).toBe(200);
      expect(await replayPreemptive.json()).toEqual({
        status: "ignored_redacted_order",
        tenantId: tId,
      });

      // W1B-P2-07: Legacy v1 senders (without x-archway-order-bridge-version: 2, e.g. e0216487 during
      // mixed-version rolling deploy) receive the already-accepted `ignored_foreign_order` terminal status
      // annotated with `reason: "redacted_order"` so they neither reject the 200 nor retry indefinitely.
      const replayLegacySender = await shell("order-event", {
        ...shopRedact,
        topic: "orders/paid",
        body: existingOrderBody,
      });
      expect(replayLegacySender.status).toBe(200);
      expect(await replayLegacySender.json()).toEqual({
        status: "ignored_foreign_order",
        reason: "redacted_order",
        tenantId: tId,
      });

      // 4. Zero receipts or co-purchase edges exist for the redacted orders.
      const counts = await withTenantTransaction(h.db.pool, tId, async (client) => {
        const receipts = await client.query(
          "select 1 from convert.order_receipts where tenant_id = $1",
          [tId],
        );
        const edges = await client.query(
          "select 1 from convert.copurchase_edges where tenant_id = $1",
          [tId],
        );
        const exclusions = await client.query(
          "select 1 from convert.redacted_orders where tenant_id = $1",
          [tId],
        );
        return {
          receipts: receipts.rowCount,
          edges: edges.rowCount,
          exclusions: exclusions.rowCount,
        };
      });
      expect(counts.receipts).toBe(0);
      expect(counts.edges).toBe(0);
      expect(counts.exclusions).toBeGreaterThanOrEqual(2);

      // 5. shop/redact purges convert.redacted_orders for the tenant.
      expect((await shell("redact-shop", { ...shopRedact, confirmedNotLive: true })).status).toBe(
        200,
      );
      const remainingExclusions = await withTenantTransaction(h.db.pool, tId, (client) =>
        client.query("select 1 from convert.redacted_orders where tenant_id = $1", [tId]),
      );
      expect(remainingExclusions.rowCount).toBe(0);
    });
  });
});
