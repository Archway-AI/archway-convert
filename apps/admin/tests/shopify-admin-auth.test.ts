import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { computeProfileDigest } from "@archwayai/convert-config";
import { createLocalJWKSet, SignJWT, type JWK } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adminAuthMode,
  authorizeAdminAuthorization,
  authorizeAdminRequest,
  isShopifyPrincipal,
  needsShopifyClientHydration,
  shopifyAdminAuthMode,
  validateShopifyAdminAuthConfig,
  verifyShopifyAdminSessionToken,
} from "../src/auth";
import { hasLiveConfigSource, loadConfigAudit, loadConfigBaseline } from "../src/plan";
import { loadReport } from "../src/live-data";
import { sample } from "../src/sample";
import { GET as overview } from "../src/app/api/analytics/overview/route";
import { POST as sampleSize } from "../src/app/api/analytics/sample-size/route";
import { POST as apply } from "../src/app/api/config/apply/route";
import { GET as auditRoute } from "../src/app/api/config/audit/route";
import { GET as baselineRoute } from "../src/app/api/config/baseline/route";
import { POST as plan } from "../src/app/api/config/plan/route";
import { POST as traceOffer } from "../src/app/api/debug/trace-offer/route";
import { POST as promote } from "../src/app/api/experiments/promote-winner/route";
import { GET as summary } from "../src/app/api/surveys/summary/route";

const API_KEY = "0123456789abcdef0123456789abcdef";
const API_SECRET = "shopify-app-secret-" + "s".repeat(24);
const SHOP = "tea-house.myshopify.com";
const SHOP_TENANT = "5b0c1f9e-8f5d-4c6a-9e3b-1f2a3b4c5d6e";
const PINNED_TENANT = "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11";
const OTHER_TENANT = "c0ffee00-1111-4222-8333-444455556666";
const API = "https://api.example.org";
const APPLY_URL = `${API}/v1/config/apply`;
const ORIGIN = "https://growthkit.archwayai.com";
const digest = computeProfileDigest(sample);

// The exact shape `GET /v1/config/export` returns for a first-visit Managed Install tenant.
const managedProfile = (deployment: string) => ({
  schemaVersion: "1.0.0",
  host: {
    adapter: "shopify",
    apiVersion: "2026-10",
    deployment,
    scopes: [],
    shopDomain: SHOP,
  },
  blocks: [],
  experiments: [],
  landingPages: [],
  rulesets: [],
  surveys: [],
});

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const nowSeconds = () => Math.floor(Date.now() / 1000);

function hs256(header: unknown, claims: unknown, secret = API_SECRET): string {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
}

function adminClaims(over: Record<string, unknown> = {}, shop = SHOP) {
  const iat = nowSeconds() - 5;
  return {
    iss: `https://${shop}/admin`,
    dest: `https://${shop}`,
    aud: API_KEY,
    sub: "70123",
    exp: iat + 60,
    nbf: iat,
    iat,
    jti: randomUUID(),
    sid: "sid-1",
    ...over,
  };
}

const shopifyToken = (
  over: Record<string, unknown> = {},
  header: unknown = { alg: "HS256", typ: "JWT" },
) => hs256(header, adminClaims(over));

/** The token a checkout UI extension gets: no Admin `iss`, a bare `dest`, and a customer `sub`. */
const checkoutToken = () =>
  hs256(
    { alg: "HS256", typ: "JWT" },
    { ...adminClaims({ sub: "gid://shopify/Customer/1" }), iss: undefined, dest: SHOP },
  );

const config = { apiKey: API_KEY, apiSecret: API_SECRET };

function shopifyEnv(over: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    CONSOLE_OIDC_ENABLED: undefined,
    CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: "true",
    CONVERT_SHOPIFY_API_KEY: API_KEY,
    CONVERT_SHOPIFY_API_SECRET: API_SECRET,
    CONVERT_API_URL: API,
    CONVERT_CONFIG_APPLY_URL: APPLY_URL,
    CONVERT_CONFIG_EXPORT_URL: undefined,
    // A gateway tenant must never be used for a Shopify session.
    CONVERT_TENANT_ID: OTHER_TENANT,
    CONVERT_ADMIN_TOKEN: undefined,
    CONVERT_ADMIN_TOKENS_JSON: undefined,
    ...over,
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return env;
}

const upstream = vi.fn<typeof fetch>();

/** Answers like apps/api: an omitted tenant resolves to the token's shop tenant. */
function respond(input: string, init?: RequestInit) {
  const url = new URL(input);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  const tenantId = url.searchParams.get("tenantId") ?? body.tenantId ?? SHOP_TENANT;
  if (url.pathname.endsWith("/analytics/overview"))
    return Response.json({
      tenantId,
      days: Number(url.searchParams.get("days")),
      currencyCode: "USD",
      activeExperimentsCount: 0,
      incrementalRevenueCents: 0,
      surveyImpressions: 0,
      surveyResponses: 0,
      surveyResponseRate: null,
      experiments: [],
    });
  if (url.pathname.endsWith("/surveys/summary"))
    return Response.json({ tenantId, days: Number(url.searchParams.get("days")), surveys: [] });
  if (url.pathname.endsWith("/config/export"))
    return Response.json({ tenantId, version: 3, digest, profile: sample });
  if (url.pathname.endsWith("/config/audit")) return Response.json({ tenantId, entries: [] });
  if (url.pathname.endsWith("/debug/trace-offer"))
    return Response.json({
      tenantId,
      tenantActive: true,
      rulesetId: "pairings",
      wouldServe: false,
      catalogSource: "host",
      catalogSize: 0,
      edgeSource: "live",
      offers: [],
      bindingDrops: [],
      trace: { rules: [] },
    });
  if (url.pathname.endsWith("/config/apply"))
    return Response.json({ applied: false, noOp: false, dryRun: true, version: 3, digest });
  if (url.pathname.endsWith("/promote-winner"))
    return Response.json({
      status: "concluded",
      experimentKey: body.experimentKey,
      winnerVariantKey: body.winnerVariantKey,
    });
  if (url.pathname.endsWith("/analytics/sample-size"))
    return Response.json({
      controlExposures: 1000,
      treatmentExposures: 1000,
      totalExposures: 2000,
    });
  return new Response("unexpected", { status: 500 });
}

beforeEach(() => {
  upstream.mockReset();
  upstream.mockImplementation(async (input, init) => respond(String(input), init));
  vi.stubGlobal("fetch", upstream);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const sameOrigin = { "sec-fetch-site": "same-origin" };
const auth = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  ...sameOrigin,
  ...extra,
});
const get = (path: string, headers: Record<string, string>) =>
  new Request(`${ORIGIN}${path}`, { headers });
const post = (path: string, body: unknown, headers: Record<string, string>) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const traceBody = {
  rulesetId: "pairings",
  context: {
    cart: {
      lines: [{ productId: "mug", variantId: "stoneware-mug", quantity: 2, unitPriceCents: 2500 }],
      subtotalCents: 5000,
      currencyCode: "USD",
    },
  },
};
const applyBody = { profile: sample, expectedVersion: 3, expectedDigest: digest, dryRun: true };

const lastCall = () => {
  const [input, init] = upstream.mock.calls.at(-1)!;
  const url = new URL(String(input));
  const body =
    typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return { url, body, headers };
};

describe("flags and configuration", () => {
  it("reads CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED as off, on or invalid", () => {
    for (const flag of [undefined, "", "false"])
      expect(shopifyAdminAuthMode({ CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: flag })).toBe("off");
    expect(shopifyAdminAuthMode({ CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: "true" })).toBe("on");
    for (const flag of ["TRUE", "1", " true", "yes"])
      expect(shopifyAdminAuthMode({ CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: flag })).toBe("invalid");
    expect(adminAuthMode({ CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: "true" })).toBe("on");
    expect(
      adminAuthMode({ CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: "true", CONSOLE_OIDC_ENABLED: "yes" }),
    ).toBe("invalid");
    expect(adminAuthMode({})).toBe("off");
  });

  it("requires a 32-hex api key, a strong secret and no static admin tokens", () => {
    const good = { CONVERT_SHOPIFY_API_KEY: API_KEY, CONVERT_SHOPIFY_API_SECRET: API_SECRET };
    expect(validateShopifyAdminAuthConfig(good)).toEqual({
      ok: true,
      config: { apiKey: API_KEY, apiSecret: API_SECRET },
    });
    const bad = { ok: false, error: "shopify_admin_auth_unconfigured" };
    for (const over of [
      { CONVERT_SHOPIFY_API_KEY: undefined },
      { CONVERT_SHOPIFY_API_KEY: "not-a-key" },
      { CONVERT_SHOPIFY_API_SECRET: undefined },
      { CONVERT_SHOPIFY_API_SECRET: "short" },
      { CONVERT_SHOPIFY_API_SECRET: "has whitespace in the secret 0123" },
      { CONVERT_ADMIN_TOKEN: "static-admin-token-0123456789" },
      { CONVERT_ADMIN_TOKENS_JSON: "[]" },
      { NODE_ENV: "production", CONVERT_SHOPIFY_API_SECRET: "x".repeat(20) },
    ])
      expect(validateShopifyAdminAuthConfig({ ...good, ...over }), JSON.stringify(over)).toEqual(
        bad,
      );
    expect(
      validateShopifyAdminAuthConfig({
        ...good,
        NODE_ENV: "production",
        CONVERT_SHOPIFY_API_SECRET: "x".repeat(32),
      }).ok,
    ).toBe(true);
  });

  it("fails closed with 503 on a malformed flag or settings, before reading the token", async () => {
    for (const over of [
      { CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: "yes" },
      { CONVERT_SHOPIFY_API_SECRET: "short" },
      { CONVERT_ADMIN_TOKEN: "static-admin-token-0123456789" },
    ]) {
      shopifyEnv(over);
      const result = await authorizeAdminRequest(
        get("/api/analytics/overview", auth(shopifyToken())),
      );
      expect(result).toMatchObject({ kind: "denied", status: 503 });
      expect((await overview(get("/api/analytics/overview", auth(shopifyToken())))).status).toBe(
        503,
      );
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("counts Shopify Admin sign-in as a live source and hydrates only header-less document loads", () => {
    shopifyEnv({ CONVERT_API_URL: undefined, CONVERT_CONFIG_APPLY_URL: undefined });
    expect(hasLiveConfigSource()).toBe(true);
    expect(needsShopifyClientHydration(new Headers())).toBe(true);
    expect(needsShopifyClientHydration(new Headers({ authorization: "Bearer x" }))).toBe(false);
    vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "false");
    expect(needsShopifyClientHydration(new Headers())).toBe(false);
  });
});

const refused = (token: string) => expect(verifyShopifyAdminSessionToken(token, config)).toBeNull();

describe("verifyShopifyAdminSessionToken", () => {
  it("accepts an embedded Admin session token", () => {
    expect(verifyShopifyAdminSessionToken(shopifyToken(), config)).toMatchObject({
      shopDomain: SHOP,
      subject: "70123",
    });
  });

  it("refuses checkout, customer account and lookalike tokens", () => {
    refused(checkoutToken());
    refused(shopifyToken({ iss: undefined }));
    refused(shopifyToken({ iss: `https://${SHOP}` }));
    refused(shopifyToken({ iss: `https://${SHOP}/admin/` }));
    refused(shopifyToken({ iss: "https://other.myshopify.com/admin" }));
    refused(shopifyToken({ dest: SHOP }));
    refused(
      shopifyToken({
        dest: "https://tea-house.example.com",
        iss: "https://tea-house.example.com/admin",
      }),
    );
    refused(shopifyToken({ dest: `https://${SHOP}:444` }));
    refused(shopifyToken({ dest: `https://${SHOP}/store` }));
    refused(shopifyToken({ sub: undefined }));
    refused(shopifyToken({ sub: "owner@example.com" }));
    refused(shopifyToken({ jti: undefined }));
    refused(shopifyToken({ aud: "another-app" }));
    refused(shopifyToken({ exp: nowSeconds() - 60 }));
    refused(
      shopifyToken({ iat: nowSeconds() - 10, nbf: nowSeconds() - 10, exp: nowSeconds() + 700 }),
    );
    refused(shopifyToken({ nbf: nowSeconds() + 120 }));
    refused(shopifyToken({}, { alg: "none" }));
    refused(shopifyToken({}, { alg: "RS256", typ: "JWT" }));
    refused(shopifyToken({}, { alg: "HS256", crit: ["exp"] }));
    refused(hs256({ alg: "HS256" }, adminClaims(), "another-secret-0123456789abcdef"));
    refused(shopifyToken({ pad: "x".repeat(9000) }));
  });
});

describe("authorizeAdminRequest with Shopify Admin sign-in", () => {
  beforeEach(() => shopifyEnv());

  it("grants a verified HS256 session as a Shopify principal with no tenant", async () => {
    const token = shopifyToken();
    const result = await authorizeAdminRequest(get("/x", auth(token)));
    expect(result).toEqual({
      kind: "granted",
      principal: {
        kind: "shopify",
        actor: "shopify:70123",
        subject: "70123",
        shopDomain: SHOP,
        authorization: `Bearer ${token}`,
      },
    });
    expect(result.kind === "granted" && isShopifyPrincipal(result.principal)).toBe(true);
  });

  it("refuses missing, checkout and RS256 tokens with 401 when only Shopify is on", async () => {
    for (const headers of [
      sameOrigin,
      auth(checkoutToken()),
      auth(hs256({ alg: "RS256", kid: "k" }, adminClaims())),
      auth("opaque-gateway-credential"),
    ])
      expect(await authorizeAdminRequest(get("/x", headers))).toEqual({
        kind: "denied",
        status: 401,
        error: "unauthorized",
      });
  });

  it("rejects dual credentials and cross-origin calls", async () => {
    expect(
      await authorizeAdminRequest(get("/x", auth(shopifyToken(), { "x-api-key": "k" }))),
    ).toMatchObject({ status: 401, error: "dual_credentials_rejected" });
    expect(
      await authorizeAdminRequest(
        get("/x", { authorization: `Bearer ${shopifyToken()}`, "sec-fetch-site": "cross-site" }),
      ),
    ).toMatchObject({ status: 403, error: "cross_origin" });
  });

  it("lets ?tenantId= name only a UUID for a Shopify session", async () => {
    const token = shopifyToken();
    expect(
      await authorizeAdminRequest(get(`/x?tenantId=${SHOP_TENANT}`, auth(token))),
    ).toMatchObject({
      kind: "granted",
    });
    for (const query of ["?tenantId=", "?tenantId=nope"])
      expect(await authorizeAdminRequest(get(`/x${query}`, auth(token)))).toMatchObject({
        status: 403,
        error: "tenant_mismatch",
      });
  });
});

describe("Console OIDC and Shopify Admin together", () => {
  const ISSUER = "http://127.0.0.1:9";
  const AUDIENCE = "https://console.example.org/api";
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = createLocalJWKSet({
    keys: [{ ...(keys.publicKey.export({ format: "jwk" }) as JWK), kid: "k1", alg: "RS256" }],
  });
  const env = {
    NODE_ENV: "test",
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: ISSUER,
    CONSOLE_OIDC_AUDIENCE: AUDIENCE,
    CONSOLE_OIDC_CLIENT_ID: "archway-console",
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
      { orgId: "org-1", storeId: "store-1", tenantId: PINNED_TENANT },
    ]),
    CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED: "true",
    CONVERT_SHOPIFY_API_KEY: API_KEY,
    CONVERT_SHOPIFY_API_SECRET: API_SECRET,
  };
  const consoleToken = () =>
    new SignJWT({
      sub: "user-1",
      azp: "archway-console",
      actor_kind: "person",
      org_id: "org-1",
      org_role: "owner",
      store_id: "store-1",
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(keys.privateKey);

  it("routes RS256 only to Console OIDC and HS256 only to Shopify", async () => {
    const consoleResult = await authorizeAdminAuthorization(`Bearer ${await consoleToken()}`, {
      env,
      jwks,
    });
    expect(consoleResult).toMatchObject({
      kind: "granted",
      principal: { actor: "console:user-1", tenantId: PINNED_TENANT },
    });
    const shopResult = await authorizeAdminAuthorization(`Bearer ${shopifyToken()}`, { env, jwks });
    expect(shopResult).toMatchObject({ kind: "granted", principal: { kind: "shopify" } });
  });

  it("never falls back between verifiers and refuses any other algorithm", async () => {
    const forgedHeader = hs256({ alg: "RS256", kid: "k1" }, adminClaims());
    const relabeled = (await consoleToken()).split(".");
    relabeled[0] = b64({ alg: "HS256", typ: "JWT" });
    for (const token of [
      forgedHeader,
      relabeled.join("."),
      hs256({ alg: "ES256" }, adminClaims()),
      hs256({ alg: "none" }, adminClaims()),
      checkoutToken(),
      "opaque",
    ])
      expect(await authorizeAdminAuthorization(`Bearer ${token}`, { env, jwks })).toEqual({
        kind: "denied",
        status: 401,
        error: "unauthorized",
      });
  });

  it("refuses static admin tokens alongside either sign-in", async () => {
    expect(
      await authorizeAdminAuthorization(`Bearer ${shopifyToken()}`, {
        env: { ...env, CONVERT_ADMIN_TOKEN: "static-admin-token-0123456789" },
        jwks,
      }),
    ).toMatchObject({ kind: "denied", status: 503 });
  });
});

describe("admin API routes with a Shopify session and no CONVERT_TENANT_ID binding", () => {
  beforeEach(() => shopifyEnv());

  it("serves reads without naming a tenant and returns the shop's verified tenant", async () => {
    const token = shopifyToken();
    const baseline = await baselineRoute(get("/api/config/baseline", auth(token)));
    expect(baseline.status).toBe(200);
    expect(await baseline.json()).toMatchObject({
      source: "live",
      version: 3,
      digest,
      tenantId: SHOP_TENANT,
      applyEnabled: true,
    });
    let call = lastCall();
    expect(call.url.href).toBe(`${API}/v1/config/export`);
    expect(call.headers.authorization).toBe(`Bearer ${token}`);

    const audit = await auditRoute(get("/api/config/audit", auth(token)));
    expect(await audit.json()).toEqual({ tenantId: SHOP_TENANT, entries: [] });
    call = lastCall();
    expect(call.url.searchParams.has("tenantId")).toBe(false);
    expect(call.url.searchParams.get("limit")).toBe("20");

    for (const [route, path] of [
      [overview, "/api/analytics/overview?days=14"],
      [summary, "/api/surveys/summary?days=14"],
    ] as const) {
      const response = await route(get(path, auth(token)));
      expect(response.status, path).toBe(200);
      expect(await response.json(), path).toMatchObject({ tenantId: SHOP_TENANT, days: 14 });
      call = lastCall();
      expect(call.url.searchParams.has("tenantId"), path).toBe(false);
      expect(call.url.searchParams.get("days"), path).toBe("14");
    }
  });

  it("serves writes and checks without naming a tenant", async () => {
    const token = shopifyToken();
    const planned = await plan(post("/api/config/plan", sample, auth(token)));
    expect(planned.status).toBe(200);
    expect(lastCall().url.searchParams.has("tenantId")).toBe(false);

    const applied = await apply(post("/api/config/apply", applyBody, auth(token)));
    expect(applied.status).toBe(200);
    expect(lastCall().body).not.toHaveProperty("tenantId");
    expect(lastCall().headers.authorization).toBe(`Bearer ${token}`);

    const size = await sampleSize(
      post("/api/analytics/sample-size", { baselineRate: 0.05, mdeRelative: 0.1 }, auth(token)),
    );
    expect(size.status).toBe(200);
    expect(lastCall().body).not.toHaveProperty("tenantId");

    const trace = await traceOffer(post("/api/debug/trace-offer", traceBody, auth(token)));
    expect(trace.status).toBe(200);
    expect(lastCall().body).not.toHaveProperty("tenantId");

    const promoted = await promote(
      post(
        "/api/experiments/promote-winner",
        { experimentKey: "pair", winnerVariantKey: "variant" },
        auth(token),
      ),
    );
    expect(promoted.status).toBe(200);
    expect(lastCall().body).not.toHaveProperty("tenantId");

    for (const call of upstream.mock.calls) {
      expect(String(call[0])).not.toContain(OTHER_TENANT);
      expect(String(call[1]?.body ?? "")).not.toContain(OTHER_TENANT);
    }
  });

  it("forwards a narrowed tenant and lets apps/api enforce it", async () => {
    const token = shopifyToken();
    const narrowed = `?tenantId=${SHOP_TENANT}`;
    expect((await baselineRoute(get(`/api/config/baseline${narrowed}`, auth(token)))).status).toBe(
      200,
    );
    expect(lastCall().url.searchParams.get("tenantId")).toBe(SHOP_TENANT);
    expect((await apply(post(`/api/config/apply${narrowed}`, applyBody, auth(token)))).status).toBe(
      200,
    );
    expect(lastCall().body.tenantId).toBe(SHOP_TENANT);
    expect(
      (await traceOffer(post(`/api/debug/trace-offer${narrowed}`, traceBody, auth(token)))).status,
    ).toBe(200);
    expect(lastCall().body.tenantId).toBe(SHOP_TENANT);
    const promoted = await promote(
      post(
        "/api/experiments/promote-winner",
        { experimentKey: "pair", winnerVariantKey: "variant", expectedTenantId: SHOP_TENANT },
        auth(token),
      ),
    );
    expect(promoted.status).toBe(200);
    expect(lastCall().body.tenantId).toBe(SHOP_TENANT);

    upstream.mockImplementationOnce(
      async () => new Response(JSON.stringify({ error: "forbidden_tenant" }), { status: 403 }),
    );
    const otherStore = await apply(
      post(`/api/config/apply?tenantId=${PINNED_TENANT}`, applyBody, auth(token)),
    );
    expect(otherStore.status).toBe(403);
  });

  it("refuses answers about another store or without a valid tenant", async () => {
    const token = shopifyToken();
    upstream.mockImplementationOnce(async () =>
      Response.json({ tenantId: PINNED_TENANT, version: 3, digest, profile: sample }),
    );
    expect(
      (await baselineRoute(get(`/api/config/baseline?tenantId=${SHOP_TENANT}`, auth(token))))
        .status,
    ).toBe(502);
    upstream.mockImplementationOnce(async () =>
      Response.json({ tenantId: "not-a-uuid", version: 3, digest, profile: sample }),
    );
    expect((await baselineRoute(get("/api/config/baseline", auth(token)))).status).toBe(502);
    upstream.mockImplementationOnce(async () => Response.json({ tenantId: "nope", entries: [] }));
    expect((await auditRoute(get("/api/config/audit", auth(token)))).status).toBe(502);
    upstream.mockImplementationOnce(async () =>
      Response.json({ tenantId: SHOP_TENANT.toUpperCase(), days: 30, surveys: [] }),
    );
    expect((await summary(get("/api/surveys/summary", auth(token)))).status).toBe(502);
  });

  it("refuses checkout tokens, anonymous callers and cross-origin callers on every route", async () => {
    const calls: [string, (headers: Record<string, string>) => Promise<Response>][] = [
      ["baseline", (h) => baselineRoute(get("/api/config/baseline", h))],
      ["audit", (h) => auditRoute(get("/api/config/audit", h))],
      ["overview", (h) => overview(get("/api/analytics/overview", h))],
      ["summary", (h) => summary(get("/api/surveys/summary", h))],
      ["plan", (h) => plan(post("/api/config/plan", sample, h))],
      ["apply", (h) => apply(post("/api/config/apply", applyBody, h))],
      ["trace", (h) => traceOffer(post("/api/debug/trace-offer", traceBody, h))],
      [
        "promote",
        (h) =>
          promote(
            post(
              "/api/experiments/promote-winner",
              { experimentKey: "a", winnerVariantKey: "b" },
              h,
            ),
          ),
      ],
      [
        "size",
        (h) =>
          sampleSize(
            post("/api/analytics/sample-size", { baselineRate: 0.05, mdeRelative: 0.1 }, h),
          ),
      ],
    ];
    for (const [name, call] of calls) {
      expect((await call(auth(checkoutToken()))).status, name).toBe(401);
      expect((await call(sameOrigin)).status, name).toBe(401);
      const crossSite = {
        authorization: `Bearer ${shopifyToken()}`,
        "sec-fetch-site": "cross-site",
      };
      expect((await call(crossSite)).status, name).toBe(403);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("feeds the server loaders and never shows sample data on failure", async () => {
    const token = `Bearer ${shopifyToken()}`;
    expect(await loadConfigBaseline(token)).toMatchObject({
      source: "live",
      tenantId: SHOP_TENANT,
    });
    expect(await loadReport("analytics/overview", token)).toMatchObject({
      source: "live",
      data: { tenantId: SHOP_TENANT },
    });
    expect(await loadConfigAudit(token)).toEqual({
      source: "live",
      tenantId: SHOP_TENANT,
      entries: [],
    });
    expect(await loadConfigBaseline(null)).toMatchObject({ source: "unavailable", status: 401 });
    upstream.mockImplementation(async () => new Response("down", { status: 500 }));
    expect(await loadConfigBaseline(token)).toMatchObject({ source: "unavailable", status: 502 });
  });

  it("loads the live baseline a freshly auto-provisioned Managed Install shop exports", async () => {
    const token = `Bearer ${shopifyToken()}`;
    const exportAs = (deployment: string) =>
      upstream.mockImplementationOnce(async () =>
        Response.json({
          tenantId: SHOP_TENANT,
          version: 0,
          digest: "1e5462e6205e1acdfc8ef75ddbfdd649223849fcfec50368ab16afad5957905d",
          profile: managedProfile(deployment),
        }),
      );
    exportAs("shopify");
    expect(await loadConfigBaseline(token)).toMatchObject({
      source: "live",
      version: 0,
      tenantId: SHOP_TENANT,
      profile: { host: { adapter: "shopify", deployment: "shopify", scopes: [] } },
    });
    // The pre-fix `default` deployment is what turned the whole Studio into 502 api_unavailable.
    exportAs("default");
    expect(await loadConfigBaseline(token)).toMatchObject({ source: "unavailable", status: 502 });
  });
});
