import { randomBytes, randomUUID } from "node:crypto";
import { applyProfile } from "@archwayai/convert-config";
import { Secret } from "@archwayai/convert-host";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createApp,
  createSignedStorefrontSessionResolver,
  signShopifyShellBridgePayload,
  verifyStorefrontSessionToken,
} from "../src/index.ts";
import { createHarness, loadPilotProfile, SUBJECT_KEY, type Harness } from "./support/harness.ts";

const SHELL_SECRET = new Secret("shell-provisioning-secret-" + randomUUID());
const SESSION_SECRET = new Secret("storefront-session-secret-" + randomUUID());
const PREFIX = "/v1/host/shopify/shell";
const MINT = `${PREFIX}/storefront-session`;
const ORIGIN = "https://merchant-store.example";
const SECURITY_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
const PILOT_SHOP_ID = "100000001";

const offersBody = {
  rulesetId: "rs_cart_gift_wrap",
  context: {
    cart: {
      currencyCode: "USD",
      subtotalCents: 100,
      lines: [{ lineId: "a", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 100 }],
    },
  },
};

interface SignInit {
  readonly secret?: Secret;
  readonly timestamp?: string;
  readonly nonce?: string;
}

function signed(path: string, body: unknown, init: SignInit = {}): RequestInit {
  const raw = JSON.stringify(body);
  const timestamp = init.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = init.nonce ?? randomBytes(16).toString("hex");
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-archway-timestamp": timestamp,
      "x-archway-nonce": nonce,
      "x-archway-signature": signShopifyShellBridgePayload(init.secret ?? SHELL_SECRET, {
        path,
        timestamp,
        nonce,
        body: raw,
      }),
    },
    body: raw,
  };
}

function expectSecured(res: Response): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(res.headers.get(name), name).toBe(value);
  }
}

describe("POST /v1/host/shopify/shell/storefront-session on PostgreSQL 18", () => {
  let h: Harness;
  let app: Hono;
  let tenantId: string;
  const shopDomain = `mint-${randomBytes(4).toString("hex")}.myshopify.com`;

  const mint = async (body: unknown, init?: SignInit, target: Hono = app) => {
    const res = await target.request(MINT, signed(MINT, body, init));
    expectSecured(res);
    return res;
  };

  beforeAll(async () => {
    h = await createHarness({
      shopifyShellProvisioningSecret: SHELL_SECRET,
      storefrontSessionSecret: SESSION_SECRET,
      resolveStorefrontSession: createSignedStorefrontSessionResolver({ secret: SESSION_SECRET }),
      dedupeReplays: true,
    });
    app = h.app;
    const provisionPath = `${PREFIX}/provision`;
    const provisioned = await app.request(
      provisionPath,
      signed(provisionPath, { shopDomain, shopId: PILOT_SHOP_ID, scopes: ["read_products"] }),
    );
    expect(provisioned.status).toBe(200);
    ({ tenantId } = (await provisioned.json()) as { tenantId: string });
    await applyProfile(h.db.pool, tenantId, loadPilotProfile(shopDomain), {
      expectedVersion: 0,
      actor: "test-operator",
    });
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("mints a v1 token for the active tenant that storefront routes accept with CORS", async () => {
    const before = Date.now();
    const res = await mint({ shopDomain, tenantId, subjectToken: "visitor-42" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      token: string;
      tenantId: string;
      expiresAtIso: string;
    };
    expect(body).toMatchObject({ status: "minted", tenantId });
    expect(body.token).toMatch(/^v1\./);
    const expiresAt = Date.parse(body.expiresAtIso);
    expect(expiresAt - before).toBeGreaterThan(899_000);
    expect(expiresAt - before).toBeLessThanOrEqual(901_000);

    const check = verifyStorefrontSessionToken(SESSION_SECRET, body.token);
    expect(check).toMatchObject({
      ok: true,
      claims: { tenantId, sub: "visitor-42", scope: "storefront" },
    });
    const resolve = createSignedStorefrontSessionResolver({ secret: SESSION_SECRET });
    expect(
      resolve(new Request("http://x/", { headers: { authorization: `Bearer ${body.token}` } })),
    ).toEqual({ tenantId, subject: "visitor-42" });

    for (const [path, payload] of [
      ["/v1/promos", {}],
      ["/v1/offers", offersBody],
    ] as const) {
      const storefront = await app.request(path, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          authorization: `Bearer ${body.token}`,
          "x-tenant-id": tenantId,
        },
        body: JSON.stringify(payload),
      });
      expect(storefront.status, path).toBe(200);
      expect(storefront.headers.get("access-control-allow-origin"), path).toBe("*");
    }
  });

  it("honours ttlSeconds within 60..3600 and rejects values outside it", async () => {
    const short = await mint({ shopDomain, ttlSeconds: 60 });
    expect(short.status).toBe(200);
    const { token } = (await short.json()) as { token: string };
    const check = verifyStorefrontSessionToken(SESSION_SECRET, token);
    expect(check.ok && check.claims.exp - check.claims.iat).toBe(60);
    expect((await mint({ shopDomain, ttlSeconds: 3600 })).status).toBe(200);
    for (const ttlSeconds of [59, 3601, 0, -1, 90.5, "900"]) {
      const res = await mint({ shopDomain, ttlSeconds });
      expect(res.status, String(ttlSeconds)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request" });
    }
  });

  it("rejects malformed bodies with 400", async () => {
    for (const body of [
      {},
      { shopDomain: "shop.example.com" },
      { shopDomain: shopDomain.toUpperCase() },
      { shopDomain, tenantId: "not-a-uuid" },
      { shopDomain, tenantId: tenantId.toUpperCase() },
      { shopDomain, subjectToken: "   " },
      { shopDomain, subjectToken: "a\u0000b" },
      { shopDomain, subjectToken: "x".repeat(257) },
      { shopDomain, extra: true },
    ]) {
      const res = await mint(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("answers 404 for an unknown shop and 403 for a mismatched tenantId", async () => {
    const unknown = await mint({ shopDomain: "never-installed.myshopify.com" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "unknown_tenant" });
    const mismatch = await mint({ shopDomain, tenantId: randomUUID() });
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toEqual({ error: "tenant_mismatch" });
  });

  it("answers 404 once the shop is uninstalled", async () => {
    const domain = `gone-${randomBytes(4).toString("hex")}.myshopify.com`;
    const shop = { shopDomain: domain, shopId: String(80_000_000_000 + (Date.now() % 1_000_000)) };
    const provisionPath = `${PREFIX}/provision`;
    const uninstallPath = `${PREFIX}/uninstall`;
    expect(
      (await app.request(provisionPath, signed(provisionPath, { ...shop, scopes: [] }))).status,
    ).toBe(200);
    expect((await mint({ shopDomain: domain })).status).toBe(200);
    expect((await app.request(uninstallPath, signed(uninstallPath, shop))).status).toBe(200);
    const res = await mint({ shopDomain: domain });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_tenant" });
  });

  it("refuses bad signatures, replayed nonces and stale timestamps with 401", async () => {
    const forged = await mint({ shopDomain }, { secret: new Secret("x".repeat(40)) });
    expect(forged.status).toBe(401);
    expect(await forged.json()).toEqual({ error: "invalid_signature" });

    const nonce = randomBytes(16).toString("hex");
    const timestamp = String(Math.floor(Date.now() / 1000));
    expect((await mint({ shopDomain }, { nonce, timestamp })).status).toBe(200);
    const replay = await mint({ shopDomain }, { nonce, timestamp });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "replayed_request" });

    const stale = await mint(
      { shopDomain },
      { timestamp: String(Math.floor(Date.now() / 1000) - 3_600) },
    );
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: "stale_timestamp" });
  });

  it("answers 503 without leaking anything when no storefront session secret is configured", async () => {
    const unconfigured = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: new Secret("provider-secret-for-tests-0123456789"),
      resolveAdminSession: () => null,
      shopifyShellProvisioningSecret: SHELL_SECRET,
      rateLimits: false,
    });
    const res = await mint({ shopDomain }, {}, unconfigured);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "storefront_session_not_configured" });
    expect(text).not.toContain(SHELL_SECRET.reveal());
  });
});
