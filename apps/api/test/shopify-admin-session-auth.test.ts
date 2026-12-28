import { createHmac, randomUUID } from "node:crypto";
import { parseConvertProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adminTokenMap,
  composeAlgPartitionedAdminResolvers,
  createApp,
  createShopifyAdminSessionResolver,
  resolveAdminTenant,
  ShopifySessionTokenError,
  verifyShopifyAdminSessionToken,
  type AdminSessionResolver,
} from "../src/index.ts";
import { parseRuntimeEnv, summarizeRuntimeConfig } from "../src/runtime/index.ts";
import {
  ADMIN_TOKEN,
  createHarness,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  type Harness,
} from "./support/harness.ts";

const API_KEY = "0123456789abcdef0123456789abcdef";
const APP_SECRET = "shopify-app-secret-" + randomUUID();
const SHOP = "admin-shop-" + randomUUID().slice(0, 8) + ".myshopify.com";
const NOW_MS = 1_800_000_000_000;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function jwt(header: unknown, claims: unknown, secret = APP_SECRET): string {
  const input = b64(header) + "." + b64(claims);
  return input + "." + createHmac("sha256", secret).update(input).digest("base64url");
}

function adminClaims(nowMs: number, shop: string, overrides: Record<string, unknown> = {}) {
  const iat = Math.floor(nowMs / 1000) - 5;
  return {
    iss: `https://${shop}/admin`,
    dest: `https://${shop}`,
    aud: API_KEY,
    sub: "42",
    exp: iat + 60,
    nbf: iat,
    iat,
    jti: randomUUID(),
    sid: "session-id",
    ...overrides,
  };
}

const adminToken = (
  overrides: Record<string, unknown> = {},
  {
    shop = SHOP,
    nowMs = NOW_MS,
    header = { alg: "HS256", typ: "JWT" } as Record<string, unknown>,
    secret = APP_SECRET,
  } = {},
) => jwt(header, adminClaims(nowMs, shop, overrides), secret);

const options = { apiKey: API_KEY, appSecret: new Secret(APP_SECRET), nowMs: NOW_MS };

function refused(token: string, opts = options) {
  expect(() => verifyShopifyAdminSessionToken(token, opts)).toThrow(ShopifySessionTokenError);
}

describe("verifyShopifyAdminSessionToken", () => {
  it("accepts a well-formed embedded Admin session token", () => {
    const verified = verifyShopifyAdminSessionToken(adminToken(), options);
    expect(verified).toMatchObject({ shopDomain: SHOP, aud: API_KEY, sub: "42" });
    expect(
      verifyShopifyAdminSessionToken(adminToken({ dest: `https://${SHOP}/` }), options),
    ).toMatchObject({
      shopDomain: SHOP,
    });
  });

  it("refuses checkout and customer account tokens: no iss, or an iss without /admin", () => {
    refused(adminToken({ iss: undefined }));
    refused(adminToken({ iss: `https://${SHOP}` }));
    refused(adminToken({ iss: `https://${SHOP}/` }));
    refused(adminToken({ iss: `https://${SHOP}/admin/` }));
    refused(adminToken({ iss: `https://${SHOP}/admin?x=1` }));
    refused(adminToken({ iss: `https://user@${SHOP}/admin` }));
    refused(adminToken({ iss: `https://${SHOP}:443/admin` }));
    refused(adminToken({ iss: `http://${SHOP}/admin` }));
    refused(adminToken({ iss: "https://other-shop.myshopify.com/admin" }));
  });

  it("refuses a dest that is not exactly an https myshopify.com origin", () => {
    for (const dest of [
      SHOP,
      "https://shop.example.com",
      `https://${SHOP}/admin`,
      `https://${SHOP}?q=1`,
      `https://${SHOP}#f`,
      `https://${SHOP}:8443`,
      `https://u:p@${SHOP}`,
      `https://${SHOP.toUpperCase()}`,
      `http://${SHOP}`,
      "https://-bad.myshopify.com",
      "https://a.b.myshopify.com",
    ]) {
      refused(adminToken({ dest, iss: `${dest}/admin` }));
    }
    const other = "shop.example.com";
    refused(adminToken({}, { shop: other }));
  });

  it("requires a safe subject", () => {
    refused(adminToken({ sub: undefined }));
    refused(adminToken({ sub: "" }));
    refused(adminToken({ sub: 42 }));
    refused(adminToken({ sub: "a b" }));
    refused(adminToken({ sub: "x".repeat(121) }));
    refused(adminToken({ sub: "person@example.com" }));
  });

  it("requires a jti and a bounded, current lifetime", () => {
    const iat = Math.floor(NOW_MS / 1000);
    refused(adminToken({ jti: undefined }));
    refused(adminToken({ jti: "a\nb" }));
    refused(adminToken({ exp: iat - 60, iat: iat - 120, nbf: iat - 120 }));
    refused(adminToken({ iat: iat + 60, nbf: iat + 60, exp: iat + 120 }));
    refused(adminToken({ nbf: iat + 60 }));
    refused(adminToken({ iat: iat - 5, nbf: iat - 5, exp: iat + 600 }));
    refused(adminToken({ exp: iat - 5 }));
    expect(
      verifyShopifyAdminSessionToken(adminToken({ iat, nbf: iat, exp: iat + 600 }), options).sub,
    ).toBe("42");
  });

  it("refuses wrong signatures, other algorithms, crit headers, wrong audience and oversized tokens", () => {
    refused(adminToken({}, { secret: "another-secret-0123456789abcdef" }));
    refused(adminToken({}, { header: { alg: "none", typ: "JWT" } }));
    refused(adminToken({}, { header: { alg: "RS256", typ: "JWT" } }));
    refused(adminToken({}, { header: { alg: "HS256", typ: "jwt+at" } }));
    refused(adminToken({}, { header: { alg: "HS256", crit: ["b64"] } }));
    refused(adminToken({ aud: "another-key" }));
    refused(adminToken({ pad: "x".repeat(8192) }));
    const [head, body] = adminToken().split(".");
    refused(`${head}.${body}.`);
    refused(`${head}.${body}`);
    refused(adminToken(), { ...options, appSecret: new Secret("short") });
  });
});

describe("composeAlgPartitionedAdminResolvers", () => {
  const rs256 = jwt({ alg: "RS256", typ: "JWT" }, { sub: "x" });
  const hs256 = adminToken();
  const seen: string[] = [];
  const oidc: AdminSessionResolver = () => {
    seen.push("oidc");
    return null;
  };
  const shopify: AdminSessionResolver = () => {
    seen.push("shopify");
    return null;
  };

  it("sends RS256 only to OIDC and HS256 only to Shopify, never falling back", async () => {
    const both = composeAlgPartitionedAdminResolvers({ oidc, shopify });
    seen.length = 0;
    expect(await both(rs256)).toBeNull();
    expect(seen).toEqual(["oidc"]);
    seen.length = 0;
    expect(await both(hs256)).toBeNull();
    expect(seen).toEqual(["shopify"]);
    seen.length = 0;
    expect(await composeAlgPartitionedAdminResolvers({ shopify })(rs256)).toBeNull();
    expect(await composeAlgPartitionedAdminResolvers({ oidc })(hs256)).toBeNull();
    expect(seen).toEqual([]);
  });

  it("refuses unknown algorithms and malformed or oversized tokens without calling a resolver", async () => {
    const both = composeAlgPartitionedAdminResolvers({ oidc, shopify });
    seen.length = 0;
    for (const token of [
      jwt({ alg: "none" }, {}),
      jwt({ alg: "ES256" }, {}),
      jwt({ typ: "JWT" }, {}),
      "opaque-static-token-0123456789",
      "a.b",
      "a.b.c.d",
      "!!.b.c",
      `${b64({ alg: "HS256" })}.${"x".repeat(8192)}.c`,
    ]) {
      expect(await both(token)).toBeNull();
    }
    expect(seen).toEqual([]);
  });
});

describe("resolveAdminTenant", () => {
  const tenant = randomUUID();
  it("defaults only for a single-tenant principal and keeps explicit tenants scoped", () => {
    const single = { actor: "a", allowedTenantIds: [tenant.toUpperCase()] };
    expect(resolveAdminTenant(single)).toEqual({ ok: true, tenantId: tenant });
    expect(resolveAdminTenant(single, tenant.toUpperCase())).toEqual({
      ok: true,
      tenantId: tenant,
    });
    expect(resolveAdminTenant(single, randomUUID())).toMatchObject({ ok: false, status: 403 });
    expect(resolveAdminTenant({ actor: "a", allowedTenantIds: "all" })).toEqual({
      ok: false,
      status: 400,
      error: "tenant_required",
    });
    expect(
      resolveAdminTenant({ actor: "a", allowedTenantIds: [tenant, randomUUID()] }),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

const live = () => Date.now();

async function connect(h: Harness, tenantId: string, shop: string, status = "active") {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
       values ($1, 'shopify', 'shopify', $2, '2026-10', $3)
       on conflict (workspace_id, host, deployment)
       do update set shop_domain = excluded.shop_domain, status = excluded.status`,
      [tenantId, shop, status],
    );
  });
}

describe("Shopify Admin session auth through createApp", () => {
  let h: Harness;
  let tenantId: string;
  let otherTenantId: string;
  const INACTIVE_SHOP = "inactive-" + randomUUID().slice(0, 8) + ".myshopify.com";
  const UNKNOWN_SHOP = "unknown-" + randomUUID().slice(0, 8) + ".myshopify.com";

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("8101", true);
    otherTenantId = await h.provisionTenant("8102", false);
    await connect(h, tenantId, SHOP);
    await connect(h, otherTenantId, INACTIVE_SHOP, "disconnected");
  });

  afterAll(async () => {
    await h.db.drop();
  });

  const shopifyAuth = { apiKey: API_KEY, appSecret: new Secret(APP_SECRET) };
  const makeApp = (resolveAdminSession?: AdminSessionResolver) =>
    createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
      rateLimits: false,
      shopifyAdminSessionAuth: shopifyAuth,
      ...(resolveAdminSession ? { resolveAdminSession } : {}),
    });

  const send = (
    app: ReturnType<typeof makeApp>,
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("resolves an active shop to exactly its tenant without break-glass force", async () => {
    const resolve = createShopifyAdminSessionResolver({ ...shopifyAuth, pool: h.db.pool });
    expect(await resolve(adminToken({}, { nowMs: live() }))).toEqual({
      actor: "shopify:42",
      allowedTenantIds: [tenantId],
      actorKind: "person",
      scopes: ["config:read", "config:write", "experiments:promote"],
    });
    const denied = { kind: "denied", status: 403, error: "forbidden" };
    expect(await resolve(adminToken({}, { nowMs: live(), shop: INACTIVE_SHOP }))).toEqual(denied);
    expect(await resolve(adminToken({}, { nowMs: live(), shop: UNKNOWN_SHOP }))).toEqual(denied);
    expect(await resolve(adminToken({ iss: undefined }, { nowMs: live() }))).toBeNull();
    expect(await resolve("not-a-token")).toBeNull();
  });

  it("auto-provisions a new Shopify shop idempotently when autoProvision is enabled and serves /v1/config/export", async () => {
    const freshShop = `managed-fresh-${randomUUID().slice(0, 8)}.myshopify.com`;
    const resolve = createShopifyAdminSessionResolver({
      ...shopifyAuth,
      pool: h.db.pool,
      autoProvision: true,
    });
    const token = adminToken({}, { nowMs: live(), shop: freshShop });
    const [a, b, c] = await Promise.all([resolve(token), resolve(token), resolve(token)]);
    expect(a).not.toBeNull();
    expect(a && "allowedTenantIds" in a).toBe(true);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    const provisionedTenantId = a && "allowedTenantIds" in a ? a.allowedTenantIds[0] : undefined;
    expect(provisionedTenantId).toBeTruthy();

    const app = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
      rateLimits: false,
      shopifyAdminSessionAuth: { ...shopifyAuth, autoProvision: true },
    });
    const exportedRes = await send(app, "GET", "/v1/config/export", token);
    expect(exportedRes.status).toBe(200);
    const exported = (await exportedRes.json()) as {
      tenantId: string;
      profile: { host: { adapter: string; deployment: string } };
      version: number;
      digest: string;
    };
    expect(exported.tenantId).toBe(provisionedTenantId);
    // A Managed Install tenant must export a profile the Admin Studio can parse and apply.
    expect(exported.profile.host).toMatchObject({ adapter: "shopify", deployment: "shopify" });
    const parsedProfile = parseConvertProfile(exported.profile);
    expect(parsedProfile.ok, JSON.stringify(parsedProfile)).toBe(true);
    expect((await send(app, "GET", "/v1/config/export?format=v1", token)).status).toBe(200);
    const plan = await send(app, "POST", "/v1/config/plan", token, { profile: exported.profile });
    expect(plan.status).toBe(200);
    expect(((await plan.json()) as { plan: { valid: boolean } }).plan.valid).toBe(true);
    const applied = await send(app, "PUT", "/v1/config/apply", token, {
      profile: exported.profile,
      expectedVersion: exported.version,
      expectedDigest: exported.digest,
    });
    expect(applied.status).toBe(200);
  });

  it("serves every operator route for a Shopify principal without a tenantId", async () => {
    const app = makeApp();
    const token = adminToken({}, { nowMs: live() });
    const exported = await send(app, "GET", "/v1/config/export", token);
    expect(exported.status).toBe(200);
    const legacy = (await exported.json()) as {
      tenantId: string;
      profile: unknown;
      version: number;
      digest: string;
    };
    expect(legacy.tenantId).toBe(tenantId);
    const v1 = await send(app, "GET", "/v1/config/export?format=v1", token);
    expect(v1.status).toBe(200);
    expect((await send(app, "GET", "/v1/config/audit", token)).status).toBe(200);
    const plan = await send(app, "POST", "/v1/config/plan", token, { profile: legacy.profile });
    expect(plan.status).toBe(200);
    const dryRun = await send(app, "PUT", "/v1/config/apply", token, {
      profile: legacy.profile,
      expectedVersion: legacy.version,
      expectedDigest: legacy.digest,
      dryRun: true,
    });
    expect(dryRun.status).toBe(200);
    const applied = await send(app, "PUT", "/v1/config/apply", token, {
      profile: legacy.profile,
      expectedVersion: legacy.version,
      expectedDigest: legacy.digest,
    });
    expect(applied.status).toBe(200);
    for (const path of [
      "/v1/analytics/overview?days=7",
      "/v1/surveys/summary?days=7",
      "/v1/analytics/surveys?days=7",
    ]) {
      const res = await send(app, "GET", path, token);
      expect(res.status, path).toBe(200);
    }
    const sample = await send(app, "POST", "/v1/analytics/sample-size", token, {
      baselineRate: 0.1,
      mdeRelative: 0.2,
    });
    expect(sample.status).toBe(200);
    const context = { cart: { currencyCode: "USD", subtotalCents: 5000, lines: [] } };
    const profile = legacy.profile as { rulesets: Array<{ id: string }> };
    const trace = await send(app, "POST", "/v1/debug/trace-offer", token, {
      rulesetId: profile.rulesets[0]!.id,
      context,
    });
    expect(trace.status).toBe(200);
    expect(await trace.json()).toMatchObject({ tenantId });
    const promo = await send(app, "POST", "/v1/debug/trace-promo", token, { kind: "promo_bar" });
    expect(promo.status).toBe(200);
    const promote = await send(app, "POST", "/v1/experiments/promote-winner", token, {
      experimentKey: "no_such_experiment",
      winnerVariantKey: "treatment",
    });
    expect(promote.status).toBe(404);
    expect(await promote.json()).toEqual({ error: "experiment_not_found" });
  });

  it("keeps explicit tenant validation: another tenant is 403 and a malformed one is 400", async () => {
    const app = makeApp();
    const token = adminToken({}, { nowMs: live() });
    expect((await send(app, "GET", `/v1/config/export?tenantId=${tenantId}`, token)).status).toBe(
      200,
    );
    for (const path of [
      `/v1/config/export?tenantId=${otherTenantId}`,
      `/v1/config/export?format=v1&tenantId=${otherTenantId}`,
      `/v1/config/audit?tenantId=${otherTenantId}`,
      `/v1/analytics/overview?tenantId=${otherTenantId}`,
      `/v1/surveys/summary?tenantId=${otherTenantId}`,
    ]) {
      expect((await send(app, "GET", path, token)).status, path).toBe(403);
    }
    for (const [method, path, body] of [
      ["POST", "/v1/config/plan", { tenantId: otherTenantId, profile: {} }],
      ["PUT", "/v1/config/apply", { tenantId: otherTenantId, profile: {} }],
      [
        "POST",
        "/v1/analytics/sample-size",
        { tenantId: otherTenantId, baselineRate: 0.1, mdeRelative: 0.2 },
      ],
      [
        "POST",
        "/v1/debug/trace-offer",
        {
          tenantId: otherTenantId,
          rulesetId: "r",
          context: { cart: { currencyCode: "USD", subtotalCents: 1, lines: [] } },
        },
      ],
      [
        "POST",
        "/v1/experiments/promote-winner",
        { tenantId: otherTenantId, experimentKey: "e", winnerVariantKey: "v" },
      ],
    ] as const) {
      expect((await send(app, method, path, token, body)).status, path).toBe(403);
    }
    expect((await send(app, "GET", "/v1/config/export?tenantId=nope", token)).status).toBe(400);
    expect(
      (await send(app, "POST", "/v1/config/plan", token, { tenantId: "nope", profile: {} })).status,
    ).toBe(400);
  });

  it("refuses checkout tokens, unknown shops, metrics and break-glass force", async () => {
    const app = makeApp();
    const checkout = jwt(
      { alg: "HS256", typ: "JWT" },
      { ...adminClaims(live(), SHOP), iss: undefined, dest: SHOP },
    );
    expect((await send(app, "GET", "/v1/config/export", checkout)).status).toBe(401);
    const unknown = adminToken({}, { nowMs: live(), shop: UNKNOWN_SHOP });
    expect((await send(app, "GET", "/v1/config/export", unknown)).status).toBe(403);
    const token = adminToken({}, { nowMs: live() });
    expect((await send(app, "GET", "/v1/metrics", token)).status).toBe(403);
    const exported = (await (await send(app, "GET", "/v1/config/export", token)).json()) as {
      profile: unknown;
    };
    const forced = await send(app, "PUT", "/v1/config/apply", token, {
      profile: exported.profile,
      force: true,
    });
    expect(forced.status).toBe(403);
    expect((await send(app, "GET", "/v1/config/export", ADMIN_TOKEN.reveal())).status).toBe(401);
  });

  it("partitions RS256 to the OIDC resolver alongside Shopify, with no fallback", async () => {
    const oidc: AdminSessionResolver = (token) =>
      token.startsWith(b64({ alg: "RS256", typ: "JWT" }))
        ? { actor: "console:op", allowedTenantIds: [otherTenantId], actorKind: "person" }
        : null;
    const app = makeApp(oidc);
    const rs256 = jwt({ alg: "RS256", typ: "JWT" }, { sub: "op" }, "unused-secret-0123456789");
    const viaOidc = await send(app, "GET", "/v1/config/export", rs256);
    expect(viaOidc.status).toBe(200);
    expect(((await viaOidc.json()) as { tenantId: string }).tenantId).toBe(otherTenantId);
    const viaShopify = await send(
      app,
      "GET",
      "/v1/config/export",
      adminToken({}, { nowMs: live() }),
    );
    expect(((await viaShopify.json()) as { tenantId: string }).tenantId).toBe(tenantId);
    expect((await send(app, "GET", "/v1/config/export", ADMIN_TOKEN.reveal())).status).toBe(401);
  });

  it("still answers 400 when a multi-tenant or all-tenant principal omits tenantId", async () => {
    const multi = adminTokenMap([
      [ADMIN_TOKEN, { actor: "ops", allowedTenantIds: "all" }],
      [
        new Secret("multi-tenant-token-0123456789abcdef"),
        { actor: "ops2", allowedTenantIds: [tenantId, otherTenantId] },
      ],
    ]);
    const app = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
      rateLimits: false,
      resolveAdminSession: multi,
    });
    for (const token of [ADMIN_TOKEN.reveal(), "multi-tenant-token-0123456789abcdef"]) {
      for (const path of [
        "/v1/config/export",
        "/v1/config/export?format=v1",
        "/v1/config/audit",
        "/v1/analytics/overview",
        "/v1/surveys/summary",
      ]) {
        expect((await send(app, "GET", path, token)).status, path).toBe(400);
      }
      for (const [method, path, body] of [
        ["POST", "/v1/config/plan", { profile: {} }],
        ["PUT", "/v1/config/apply", { profile: {} }],
        ["POST", "/v1/analytics/sample-size", { baselineRate: 0.1, mdeRelative: 0.2 }],
        [
          "POST",
          "/v1/debug/trace-offer",
          {
            rulesetId: "r",
            context: { cart: { currencyCode: "USD", subtotalCents: 1, lines: [] } },
          },
        ],
        ["POST", "/v1/debug/trace-promo", { kind: "promo_bar" }],
        ["POST", "/v1/experiments/promote-winner", { experimentKey: "e", winnerVariantKey: "v" }],
      ] as const) {
        expect((await send(app, method, path, token, body)).status, path).toBe(400);
      }
    }
  });

  it("refuses to build an app with no admin resolver or a weak Shopify secret", () => {
    const base = {
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
    };
    expect(() => createApp(base)).toThrow("resolveAdminSession or shopifyAdminSessionAuth");
    expect(() =>
      createApp({
        ...base,
        shopifyAdminSessionAuth: { apiKey: API_KEY, appSecret: new Secret("short") },
      }),
    ).toThrow("shopifyAdminSessionAuth.appSecret");
  });
});

describe("SHOPIFY_ADMIN_SESSION_AUTH_ENABLED runtime configuration", () => {
  const required = {
    DATABASE_URL: "postgresql://localhost/test",
    CONVERT_SUBJECT_HASH_KEY: randomUUID(),
    CONVERT_PROVIDER_SECRET: randomUUID(),
  };
  const shopify = {
    SHOPIFY_API_KEY: API_KEY,
    SHOPIFY_APP_SECRET: APP_SECRET,
    SHOPIFY_APP_ORIGIN: "https://convert.example.test",
  };
  const oidc = {
    NODE_ENV: "test",
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: "http://127.0.0.1:4555",
    CONSOLE_OIDC_AUDIENCE: "https://convert.example.test/api",
    CONSOLE_OIDC_CLIENT_ID: "convert-api",
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
      { orgId: "org_1", storeId: "store_1", tenantId: randomUUID() },
    ]),
  };

  it("treats unset, empty and false as off and rejects malformed flags", () => {
    const config = parseRuntimeEnv({
      ...required,
      CONVERT_ADMIN_TOKEN: randomUUID(),
      CONVERT_ADMIN_TENANT_IDS: "all",
    });
    expect(config.shopifyAdminSessionAuth).toBeUndefined();
    expect(summarizeRuntimeConfig(config).shopifyAdminSessionAuthEnabled).toBe(false);
    for (const flag of ["", "false"]) {
      const off = parseRuntimeEnv({
        ...required,
        CONVERT_ADMIN_TOKEN: randomUUID(),
        CONVERT_ADMIN_TENANT_IDS: "all",
        SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: flag,
      });
      expect(off.shopifyAdminSessionAuth).toBeUndefined();
    }
    for (const flag of ["TRUE", "1", " true", "yes"]) {
      expect(() =>
        parseRuntimeEnv({ ...required, ...shopify, SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: flag }),
      ).toThrow("Invalid SHOPIFY_ADMIN_SESSION_AUTH_ENABLED");
    }
  });

  it("runs standalone on the Shopify binding with no other admin auth", () => {
    const config = parseRuntimeEnv({
      ...required,
      ...shopify,
      SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
    });
    expect(config.resolveAdminSession).toBeUndefined();
    expect(config.shopifyAdminSessionAuth?.apiKey).toBe(API_KEY);
    expect(config.shopifyAdminSessionAuth?.appSecret.reveal()).toBe(APP_SECRET);
    expect(summarizeRuntimeConfig(config).shopifyAdminSessionAuthEnabled).toBe(true);
    expect(JSON.stringify(summarizeRuntimeConfig(config))).not.toContain(APP_SECRET);
  });

  it("combines with Console OIDC", () => {
    const config = parseRuntimeEnv({
      ...required,
      ...shopify,
      ...oidc,
      SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
    });
    expect(typeof config.resolveAdminSession).toBe("function");
    expect(config.shopifyAdminSessionAuth).toBeDefined();
  });

  it("refuses static admin tokens and a missing Shopify binding", () => {
    for (const key of [
      "CONVERT_ADMIN_TOKEN",
      "CONVERT_ADMIN_ACTOR",
      "CONVERT_ADMIN_TENANT_IDS",
      "CONVERT_ADMIN_TOKENS_JSON",
    ]) {
      expect(() =>
        parseRuntimeEnv({
          ...required,
          ...shopify,
          SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
          [key]: randomUUID(),
        }),
      ).toThrow("cannot be combined with static admin tokens");
    }
    expect(() =>
      parseRuntimeEnv({ ...required, SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true" }),
    ).toThrow("requires the SHOPIFY binding");
  });

  it("enforces the production secret floor on the Shopify app secret", () => {
    const prod = {
      ...required,
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://db.example.test/convert?sslmode=require",
      CONVERT_SUBJECT_HASH_KEY: "s".repeat(32),
      CONVERT_PROVIDER_SECRET: "p".repeat(32),
      ...shopify,
      SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
    };
    expect(() => parseRuntimeEnv({ ...prod, SHOPIFY_APP_SECRET: "x".repeat(20) })).toThrow(
      "SHOPIFY_APP_SECRET must be at least 32 bytes",
    );
    expect(
      parseRuntimeEnv({ ...prod, SHOPIFY_APP_SECRET: "x".repeat(32) }).shopifyAdminSessionAuth,
    ).toBeDefined();
  });

  it("parses SHOPIFY_ADMIN_SESSION_AUTO_PROVISION fail-closed and rejects invalid values", () => {
    const off = parseRuntimeEnv({
      ...required,
      ...shopify,
      SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
    });
    expect(off.shopifyAdminSessionAuth?.autoProvision).toBe(false);

    const on = parseRuntimeEnv({
      ...required,
      ...shopify,
      SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
      SHOPIFY_ADMIN_SESSION_AUTO_PROVISION: "true",
    });
    expect(on.shopifyAdminSessionAuth?.autoProvision).toBe(true);

    expect(() =>
      parseRuntimeEnv({
        ...required,
        ...shopify,
        SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
        SHOPIFY_ADMIN_SESSION_AUTO_PROVISION: "yes",
      }),
    ).toThrow("Invalid SHOPIFY_ADMIN_SESSION_AUTO_PROVISION");
  });
});
