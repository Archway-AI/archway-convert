import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { createLocalJWKSet, type JWK } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  adminSession,
  applyAdminResponseHeaders,
  CONFLICTING_ADMIN_CREDENTIAL_HEADERS,
  rejectDualCredentials,
  S2S_HEADER_NONCE,
  S2S_HEADER_SIGNATURE,
  S2S_HEADER_TIMESTAMP,
} from "../src/admin-auth.ts";
import { createApp } from "../src/app.ts";
import {
  CONSOLE_APP_SCHEMA_ID,
  resolveAppDeepLink,
  validateConsoleAppManifest,
  type ConsoleAppManifest,
} from "../src/console-app-manifest.ts";
import {
  assertUnambiguousAdminAuthMode,
  createConsoleOidcResolver,
  DEFAULT_MAX_TOKEN_TTL_SECONDS,
  pinnedJwksFetch,
  validateConsoleOidcConfig,
  type HttpsTransport,
} from "../src/console-oidc.ts";
import { parseRuntimeEnv } from "../src/runtime/env.ts";
import {
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  hardenNodeHttpServer,
  serveApi,
} from "../src/server.ts";
import { createHarness, PROVIDER_SECRET, SUBJECT_KEY, type Harness } from "./support/harness.ts";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const MANIFEST_PATH = join(REPO_ROOT, "console-app.manifest.json");
const RAW_MANIFEST: unknown = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));

const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const nowSec = () => Math.floor(Date.now() / 1000);

interface SigningKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: JWK;
}

function makeRsaKey(kid: string): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    jwk: { ...(publicKey.export({ format: "jwk" }) as JWK), kid, alg: "RS256", use: "sig" },
  };
}

function makeFakeJwksTransport() {
  const request = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn() });
  let capturedOptions: RequestOptions | undefined;
  let onResponse: ((response: IncomingMessage) => void) | undefined;
  const transport: HttpsTransport = (options, callback) => {
    capturedOptions = options;
    onResponse = callback;
    return request as unknown as ClientRequest;
  };
  return {
    transport,
    request,
    get options() {
      return capturedOptions;
    },
    respond(statusCode: number, headers: Record<string, string>) {
      const response = Object.assign(new PassThrough(), { statusCode, headers });
      onResponse!(response as unknown as IncomingMessage);
      return response;
    },
  };
}

const PUBLIC_IPV4_ANSWER = [{ address: "93.184.216.34", family: 4 as const }] as const;
const resolvePublicIpv4 = async () => PUBLIC_IPV4_ANSWER;
const resolveMismatchedFamily = async () => [{ address: "93.184.216.34", family: 6 as const }];

const KEY_A = makeRsaKey("console-key-1");

function assertAdminSecurityHeaders(res: Response, label: string) {
  expect(res.headers.get("cache-control"), `${label} cache-control`).toBe("private, no-store");
  expect(res.headers.get("vary"), `${label} vary`).toContain("Authorization");
  expect(res.headers.get("x-content-type-options"), `${label} nosniff`).toBe("nosniff");
  expect(res.headers.get("referrer-policy"), `${label} referrer-policy`).toBe("no-referrer");
}

function signJwt(
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
  key: SigningKey = KEY_A,
): string {
  const header: Record<string, unknown> = {
    alg: "RS256",
    typ: "at+jwt",
    kid: key.kid,
    ...headerOverrides,
  };
  for (const [k, v] of Object.entries(header)) {
    if (v === undefined) delete header[k];
  }
  const body: Record<string, unknown> = { ...claims };
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined) delete body[k];
  }
  const head = b64(JSON.stringify(header));
  const payload = b64(JSON.stringify(body));
  const signature = createSign("RSA-SHA256").update(`${head}.${payload}`).sign(key.privateKey);
  return `${head}.${payload}.${b64(signature)}`;
}

describe("console-app.manifest.json (archway.console-app.v1)", () => {
  it("publishes a valid Convert Console manifest with exact canonical fields", () => {
    const result = validateConsoleAppManifest(RAW_MANIFEST);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));

    expect(result.manifest).toEqual({
      schema: CONSOLE_APP_SCHEMA_ID,
      appSlug: "convert",
      displayName: "Convert",
      category: "growth",
      tier: 1,
      launcherOrder: 30,
      storeScope: "required",
      surfaces: {
        studioUrl: "https://convert.archwayai.com",
        apiBaseUrl: "https://api.convert.archwayai.com",
        healthPath: "/health",
        readyPath: "/ready",
        configBasePath: "/v1/config",
        mcpPath: "/v1/mcp",
      },
      auth: {
        mode: "oidc_jwt_v1",
        actorKinds: ["person"],
        allowedRoles: ["owner", "admin"],
        roleMap: {
          owner: "admin",
          admin: "admin",
        },
      },
      config: {
        schema: "archway.convert.config.v1",
        supportsPlanHash: true,
        supportsDryRun: true,
      },
      deepLinks: {
        overview: "/",
        rulesets: "/rulesets",
        blocks: "/blocks",
        promos: "/promos",
        surveys: "/surveys",
        landing_pages: "/landing-pages",
        config: "/config",
      },
      pairedApps: ["commerce", "subscriptions", "campaigns", "content"],
    });
  });

  it("maps every declared deepLinks entry to a real Admin Studio App Router page and resolves cleanly", () => {
    const result = validateConsoleAppManifest(RAW_MANIFEST);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const manifest = result.manifest;
    const links = manifest.deepLinks ?? {};
    expect(Object.keys(links).length).toBeGreaterThan(0);

    for (const [key, template] of Object.entries(links)) {
      const resolved = resolveAppDeepLink(manifest, key);
      const expected =
        template === "/"
          ? manifest.surfaces.studioUrl
          : `${manifest.surfaces.studioUrl}${template}`;
      expect(resolved).toBe(expected);

      const pagePath =
        template === "/"
          ? join(REPO_ROOT, "apps/admin/src/app/page.tsx")
          : join(REPO_ROOT, "apps/admin/src/app", template.slice(1), "page.tsx");
      expect(
        existsSync(pagePath),
        `Missing Admin Studio page for deepLink ${key}: ${pagePath}`,
      ).toBe(true);
    }

    expect(() => resolveAppDeepLink(manifest, "unknown")).toThrow(/Unknown deep link/);
    expect(() => resolveAppDeepLink(manifest, "overview", { extra: "1" })).toThrow(
      /Unexpected deep link/,
    );
    expect(() => resolveAppDeepLink(manifest, "__proto__")).toThrow(/Unknown deep link/);
  });

  it("resolves parameterized deepLinks safely and rejects traversal inputs", () => {
    const base = RAW_MANIFEST as Record<string, unknown>;
    const validated = validateConsoleAppManifest({
      ...base,
      deepLinks: { experiment: "/experiments/{id}" },
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error(JSON.stringify(validated.issues));
    expect(resolveAppDeepLink(validated.manifest, "experiment", { id: "exp_1" })).toBe(
      "https://convert.archwayai.com/experiments/exp_1",
    );
    expect(() => resolveAppDeepLink(validated.manifest, "experiment", {})).toThrow(/Missing/);
    expect(() => resolveAppDeepLink(validated.manifest, "experiment", { id: ".." })).toThrow(
      /Invalid/,
    );
    expect(() => resolveAppDeepLink(validated.manifest, "experiment", { id: "a/b" })).toThrow(
      /Invalid/,
    );
  });

  it("rejects unexpected fields, store-runtime leakage, secrets, and malformed contracts", () => {
    const base = RAW_MANIFEST as ConsoleAppManifest;
    const invalidVariants: readonly Record<string, unknown>[] = [
      { ...base, schema: "archway.console-app.v2" },
      { ...base, hostKit: { surface: "shopify" } },
      { ...base, extensionSurfaces: ["checkout_ui"] },
      { ...base, appSlug: "Convert" },
      { ...base, appSlug: "a" },
      { ...base, appSlug: "a".repeat(65) },
      { ...base, displayName: "" },
      { ...base, displayName: "Convert shpat_0123456789abcdef0123456789abcdef" },
      { ...base, displayName: "ops@example.com" },
      { ...base, category: "invalid" },
      { ...base, tier: 0 },
      { ...base, tier: 4 },
      { ...base, launcherOrder: -1 },
      { ...base, launcherOrder: 1000 },
      { ...base, storeScope: "many" },
      { ...base, surfaces: { ...base.surfaces, studioUrl: "http://convert.archwayai.com" } },
      { ...base, surfaces: { ...base.surfaces, studioUrl: "https://convert.archwayai.com:443" } },
      { ...base, surfaces: { ...base.surfaces, studioUrl: "https://u:p@convert.archwayai.com" } },
      { ...base, surfaces: { ...base.surfaces, studioUrl: "https://10.0.0.1" } },
      {
        ...base,
        surfaces: { ...base.surfaces, apiBaseUrl: "https://api.convert.archwayai.com?x=1" },
      },
      { ...base, surfaces: { ...base.surfaces, apiBaseUrl: "https://xn--evil.example.com" } },
      { ...base, surfaces: { ...base.surfaces, healthPath: "/health/" } },
      { ...base, surfaces: { ...base.surfaces, readyPath: "//ready" } },
      { ...base, surfaces: { ...base.surfaces, mcpPath: "/../mcp" } },
      { ...base, auth: { ...base.auth, actorKinds: ["human"] } },
      { ...base, auth: { ...base.auth, clientSecret: "fixture" } },
      { ...base, auth: { ...base.auth, roleMap: { owner: "admin" } } },
      {
        ...base,
        auth: { ...base.auth, roleMap: { owner: "admin", admin: "admin", viewer: "read" } },
      },
      { ...base, config: { ...base.config, schema: "convert-profile.v1" } },
      { ...base, config: undefined, tier: 2 },
      { ...base, config: undefined }, // surfaces.configBasePath still present
      { ...base, pairedApps: ["convert"] },
      { ...base, pairedApps: Array(17).fill("commerce") },
      { ...base, deepLinks: { badKey: "/ok" } },
      { ...base, deepLinks: { traversal: "/a/../b" } },
      { ...base, deepLinks: { query: "/rulesets?x=1" } },
      { ...base, deepLinks: { dup: "/a/{id}/{id}" } },
    ];
    for (const candidate of invalidVariants) {
      expect(validateConsoleAppManifest(candidate).ok, JSON.stringify(candidate)).toBe(false);
    }
  });
});

describe("mounted surfaces, OIDC hardening, dual-credential rejection, and HTTP hygiene", () => {
  let h: Harness;
  let tenantId: string;
  let otherTenantId: string;
  const ORG_ID = "org_archway_test";
  const STORE_UUID_UPPER = "11111111-1111-4111-8111-ABCDEF123456";
  const STORE_UUID_LOWER = STORE_UUID_UPPER.toLowerCase();
  const ISSUER = "https://console.example.test";
  const AUDIENCE = "https://api.convert.archwayai.com";
  const CLIENT_ID = "archway-convert-prod";
  const localJwks = createLocalJWKSet({ keys: [KEY_A.jwk] });

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("8801", false);
    otherTenantId = await h.provisionTenant("8802", false);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  function buildOidcApp(
    overrides: {
      maxTokenTtlSeconds?: number;
      bindings?: readonly { orgId: string; storeId: string; tenantId: string }[];
    } = {},
  ) {
    const validated = validateConsoleOidcConfig({
      CONSOLE_OIDC_ISSUER: ISSUER,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
      ...(overrides.maxTokenTtlSeconds !== undefined
        ? { CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS: String(overrides.maxTokenTtlSeconds) }
        : {}),
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(
        overrides.bindings ?? [
          { orgId: ORG_ID, storeId: STORE_UUID_UPPER, tenantId: tenantId.toUpperCase() },
        ],
      ),
    });
    if (!validated.ok) throw new Error("Expected valid test OIDC config");
    const resolveAdminSession = createConsoleOidcResolver(validated.config, { jwks: localJwks });
    return createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      providerSecret: PROVIDER_SECRET,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession,
      rateLimits: false,
    });
  }

  function makeClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
    const issued = nowSec();
    return {
      iss: ISSUER,
      aud: AUDIENCE,
      azp: CLIENT_ID,
      sub: "usr_operator_1",
      jti: randomUUID(),
      iat: issued,
      exp: issued + 900,
      actor_kind: "person",
      org_id: ORG_ID,
      org_role: "admin",
      store_id: STORE_UUID_UPPER,
      ...over,
    };
  }

  it("mounts every surface declared in console-app.manifest.json and records console:<sub> audit actor", async () => {
    const validated = validateConsoleAppManifest(RAW_MANIFEST);
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error("invalid manifest");
    const { surfaces, config } = validated.manifest;

    const app = buildOidcApp();
    const token = signJwt(
      makeClaims({ store_role: "admin", commerce_org_id: tenantId.toUpperCase() }),
    );
    const authHeaders = { authorization: `Bearer ${token}` };

    // 1. /health and /ready
    const health = await app.request(surfaces.healthPath);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");

    const ready = await app.request(surfaces.readyPath);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
    expect(ready.headers.get("cache-control")).toBe("no-store");
    expect(ready.headers.get("x-content-type-options")).toBe("nosniff");

    // 2. /v1/config/schema.json (public) and /v1/config/* (authenticated)
    const schemaRes = await app.request(`${surfaces.configBasePath}/schema.json`);
    expect(schemaRes.status).toBe(200);
    expect(await schemaRes.json()).toMatchObject({
      properties: { schema: { const: config!.schema } },
    });

    const exportedRes = await app.request(`${surfaces.configBasePath}/export?format=v1`, {
      headers: authHeaders,
    });
    expect(exportedRes.status).toBe(200);
    assertAdminSecurityHeaders(exportedRes, "config export");
    const exported = (await exportedRes.json()) as {
      tenantId: string;
      revision: string;
      config: Record<string, unknown>;
    };
    // Uppercase store_id in the token and tenantId in the binding are canonicalized to lowercase.
    expect(exported.tenantId).toBe(tenantId.toLowerCase());

    const diffRes = await app.request(`${surfaces.configBasePath}/diff`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ config: exported.config }),
    });
    expect(diffRes.status).toBe(200);
    assertAdminSecurityHeaders(diffRes, "config diff");
    const diff = (await diffRes.json()) as { base_revision: string; plan_hash: string };

    // Apply via v1 dry_run and verify live apply writes `console:usr_operator_1` actor
    const dryApplyRes = await app.request(`${surfaces.configBasePath}/apply`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ config: exported.config }),
    });
    expect(dryApplyRes.status).toBe(200);
    assertAdminSecurityHeaders(dryApplyRes, "config dry apply");
    expect(await dryApplyRes.json()).toMatchObject({ dry_run: true, applied: false });

    const liveApplyRes = await app.request(`${surfaces.configBasePath}/apply`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "content-type": "application/json",
        "idempotency-key": `console-actor-check-${randomUUID()}`,
      },
      body: JSON.stringify({
        config: {
          schema: "archway.convert.config.v1",
          schema_version: "1",
          resources: {
            promo_placements: [
              { key: "console_bar", kind: "promo_bar", messages: ["Free shipping over $50"] },
            ],
          },
        },
        dry_run: false,
        expected_revision: diff.base_revision,
        plan_hash: (
          (await (
            await app.request(`${surfaces.configBasePath}/diff`, {
              method: "POST",
              headers: { ...authHeaders, "content-type": "application/json" },
              body: JSON.stringify({
                config: {
                  schema: "archway.convert.config.v1",
                  schema_version: "1",
                  resources: {
                    promo_placements: [
                      {
                        key: "console_bar",
                        kind: "promo_bar",
                        messages: ["Free shipping over $50"],
                      },
                    ],
                  },
                },
              }),
            })
          ).json()) as { plan_hash: string }
        ).plan_hash,
      }),
    });
    expect(liveApplyRes.status).toBe(200);
    assertAdminSecurityHeaders(liveApplyRes, "config live apply");
    const auditRows = await h.db.pool.query<{ actor: string }>(
      "select actor from convert.config_audit_log where workspace_id = $1 order by applied_at desc, audit_id desc limit 1",
      [tenantId],
    );
    expect(auditRows.rows[0]?.actor).toBe("console:usr_operator_1");
    const receiptRows = await h.db.pool.query<{ actor: string }>(
      "select actor from convert.config_apply_receipts where workspace_id = $1 order by created_at desc limit 1",
      [tenantId],
    );
    expect(receiptRows.rows[0]?.actor).toBe("console:usr_operator_1");

    // 3. /v1/mcp (authenticated Streamable HTTP) and /mcp/manifest agreement
    const mcpUnauth = await app.request(surfaces.mcpPath!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(mcpUnauth.status).toBe(401);
    assertAdminSecurityHeaders(mcpUnauth, "mcp unauth");

    const mcpInit = await app.request(surfaces.mcpPath!, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {} },
      }),
    });
    expect(mcpInit.status).toBe(200);
    assertAdminSecurityHeaders(mcpInit, "mcp init");
    expect(await mcpInit.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "archway-convert" } },
    });

    const mcpManifestRes = await app.request("/mcp/manifest");
    expect(mcpManifestRes.status).toBe(200);
    expect(await mcpManifestRes.json()).toMatchObject({
      endpoints: { mcp: { path: surfaces.mcpPath } },
    });

    // 4. Other admin routes emit full admin security headers on success and error responses
    const overviewOk = await app.request(`/v1/analytics/overview?tenantId=${tenantId}`, {
      headers: authHeaders,
    });
    expect(overviewOk.status).toBe(200);
    assertAdminSecurityHeaders(overviewOk, "analytics overview ok");

    const overviewForbiddenTenant = await app.request(
      `/v1/analytics/overview?tenantId=${otherTenantId}`,
      { headers: authHeaders },
    );
    expect(overviewForbiddenTenant.status).toBe(403);
    assertAdminSecurityHeaders(overviewForbiddenTenant, "analytics overview 403");

    const surveysSummary = await app.request(`/v1/surveys/summary?tenantId=${tenantId}`, {
      headers: authHeaders,
    });
    expect(surveysSummary.status).toBe(200);
    assertAdminSecurityHeaders(surveysSummary, "surveys summary ok");

    const metricsForbidden = await app.request("/v1/metrics", { headers: authHeaders });
    expect(metricsForbidden.status).toBe(403);
    assertAdminSecurityHeaders(metricsForbidden, "metrics 403");

    const metricsUnauth = await app.request("/v1/metrics");
    expect(metricsUnauth.status).toBe(401);
    assertAdminSecurityHeaders(metricsUnauth, "metrics 401");
  });

  it("enforces storeScope=required with distinct 403 store_selection_required and never trusts X-Store-Id", async () => {
    const app = buildOidcApp();
    const missingStoreToken = signJwt(makeClaims({ store_id: undefined }));

    for (const [label, init] of [
      ["config export", { path: "/v1/config/export?format=v1", method: "GET" }],
      ["mcp", { path: "/v1/mcp", method: "POST", body: "{}" }],
      [
        "analytics overview",
        { path: `/v1/analytics/overview?tenantId=${tenantId}`, method: "GET" },
      ],
    ] as const) {
      const res = await app.request(init.path, {
        method: init.method,
        headers: {
          authorization: `Bearer ${missingStoreToken}`,
          "x-store-id": STORE_UUID_LOWER,
          "x-archway-tenant-id": tenantId,
          "content-type": "application/json",
        },
        ...("body" in init ? { body: init.body } : {}),
      });
      expect(res.status, label).toBe(403);
      expect(await res.json(), label).toEqual({ error: "store_selection_required" });
      assertAdminSecurityHeaders(res, label);
    }

    // Malformed store_id returns 403 forbidden (not store_selection_required)
    for (const badStore of ["", "bad store", [STORE_UUID_LOWER]]) {
      const tok = signJwt(makeClaims({ store_id: badStore }));
      const res = await app.request("/v1/config/export?format=v1", {
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
      assertAdminSecurityHeaders(res, "malformed store_id");
    }
  });

  it("rejects plural store_ids[], store_role without store_id, invalid store_role/commerce_org_id, and non-person actors", async () => {
    const app = buildOidcApp();
    const cases: [string, Record<string, unknown>][] = [
      ["store_ids array with store_id", { store_ids: [STORE_UUID_LOWER] }],
      ["store_ids array without store_id", { store_id: undefined, store_ids: [STORE_UUID_LOWER] }],
      ["store_ids empty array", { store_ids: [] }],
      ["store_role without store_id", { store_id: undefined, store_role: "admin" }],
      ["malformed store_role", { store_role: "Admin Role!" }],
      ["non-string store_role", { store_role: 42 }],
      ["malformed commerce_org_id", { commerce_org_id: "not-a-uuid" }],
      ["actor_kind agent", { actor_kind: "agent" }],
      ["actor_kind human (retired)", { actor_kind: "human" }],
      ["actor_kind omitted", { actor_kind: undefined }],
    ];

    for (const [label, overrides] of cases) {
      const token = signJwt(makeClaims(overrides));
      const res = await app.request("/v1/config/export?format=v1", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status, label).toBe(403);
      expect(await res.json(), label).toEqual({ error: "forbidden" });
      assertAdminSecurityHeaders(res, label);
    }
  });

  describe("Better Auth 1.7.30 multi-store tokens (Console PR #32)", () => {
    const SECOND_STORE_UUID = "22222222-2222-4222-8222-abcdef654321";
    const exportConfig = (app: ReturnType<typeof buildOidcApp>, token: string) =>
      app.request("/v1/config/export?format=v1", {
        headers: { authorization: `Bearer ${token}` },
      });

    /** The exact claim set Console signs; `store` is omitted when no active store resolves. */
    function consoleWireClaims(store?: { store_id: string; store_role: string }) {
      const issued = nowSec();
      return {
        iss: ISSUER,
        aud: [AUDIENCE, `${ISSUER}/api/auth/oauth2/userinfo`],
        azp: CLIENT_ID,
        client_id: CLIENT_ID,
        sub: "Zq3vT8mLx0RkP5sWn7YcB2hJd9GfA4Ue",
        jti: randomUUID().replaceAll("-", ""),
        sid: "Hc6yN1bVt4QwE8rKz2MxS7pLj5DgF0Ua",
        scope: "openid offline_access",
        iat: issued,
        exp: issued + 900,
        actor_kind: "person",
        org_id: ORG_ID,
        org_role: "owner",
        ...store,
      };
    }

    it("switches between two stores in one org and requires a selection once a refresh drops store_id", async () => {
      const app = buildOidcApp({
        bindings: [
          { orgId: ORG_ID, storeId: STORE_UUID_LOWER, tenantId },
          { orgId: ORG_ID, storeId: SECOND_STORE_UUID, tenantId: otherTenantId },
        ],
      });
      for (const [store_id, store_role, expectedTenant, siblingTenant] of [
        [STORE_UUID_LOWER, "owner", tenantId, otherTenantId],
        [SECOND_STORE_UUID, "admin", otherTenantId, tenantId],
      ] as const) {
        const token = signJwt(consoleWireClaims({ store_id, store_role }));
        const res = await exportConfig(app, token);
        expect(res.status, store_role).toBe(200);
        expect(await res.json(), store_role).toMatchObject({ tenantId: expectedTenant });
        const sibling = await app.request(`/v1/analytics/overview?tenantId=${siblingTenant}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(sibling.status, `${store_role} sibling store`).toBe(403);
      }

      const refreshed = await exportConfig(app, signJwt(consoleWireClaims()));
      expect(refreshed.status).toBe(403);
      expect(await refreshed.json()).toEqual({ error: "store_selection_required" });
      assertAdminSecurityHeaders(refreshed, "refreshed without store_id");
    });

    it.each(["viewer", "member", "read_only"])(
      "refuses store_role %s even for org owners and admins",
      async (store_role) => {
        const app = buildOidcApp();
        for (const org_role of ["owner", "admin"]) {
          const token = signJwt({
            ...consoleWireClaims({ store_id: STORE_UUID_LOWER, store_role }),
            org_role,
          });
          const res = await exportConfig(app, token);
          expect(res.status, org_role).toBe(403);
          expect(await res.json(), org_role).toEqual({ error: "forbidden" });
          assertAdminSecurityHeaders(res, org_role);
        }
      },
    );
  });

  it("enforces maxTokenTtlSeconds (default <= 3600 and configurable) and rejects dangerous JWS headers", async () => {
    const defaultApp = buildOidcApp();
    const issued = nowSec();

    // Exactly 3600s succeeds
    const atLimit = signJwt(
      makeClaims({ iat: issued, exp: issued + DEFAULT_MAX_TOKEN_TTL_SECONDS }),
    );
    expect(
      (
        await defaultApp.request("/v1/config/export?format=v1", {
          headers: { authorization: `Bearer ${atLimit}` },
        })
      ).status,
    ).toBe(200);

    // 3601s, missing iat, exp <= iat, exp - nbf > maxTtl, and backdated iat with exp - now > maxTtl + 30 all fail 401
    for (const [label, overrides] of [
      ["exp - iat > 3600", { iat: issued, exp: issued + 3601 }],
      ["missing iat", { iat: undefined, exp: issued + 300 }],
      ["exp <= iat", { iat: issued, exp: issued }],
      ["exp - nbf > 3600", { iat: issued - 10, nbf: issued - 3600, exp: issued + 60 }],
      ["exp - now > 3630 via backdated iat", { iat: issued + 10, exp: issued + 3640 }],
    ] as const) {
      const token = signJwt(makeClaims(overrides));
      const res = await defaultApp.request("/v1/config/export?format=v1", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status, label).toBe(401);
      expect(await res.json(), label).toEqual({ error: "unauthorized" });
      assertAdminSecurityHeaders(res, label);
    }

    // Custom lower maxTokenTtlSeconds (900s)
    const shortTtlApp = buildOidcApp({ maxTokenTtlSeconds: 900 });
    expect(
      (
        await shortTtlApp.request("/v1/config/export?format=v1", {
          headers: {
            authorization: `Bearer ${signJwt(makeClaims({ iat: issued, exp: issued + 900 }))}`,
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await shortTtlApp.request("/v1/config/export?format=v1", {
          headers: {
            authorization: `Bearer ${signJwt(makeClaims({ iat: issued, exp: issued + 901 }))}`,
          },
        })
      ).status,
    ).toBe(401);

    // Invalid TTL env bounds fail closed
    for (const badTtl of ["59", "3601", "0", "-10", "abc", "900.5"]) {
      expect(
        validateConsoleOidcConfig({
          CONSOLE_OIDC_ISSUER: ISSUER,
          CONSOLE_OIDC_AUDIENCE: AUDIENCE,
          CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
          CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS: badTtl,
          CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
            { orgId: ORG_ID, storeId: STORE_UUID_LOWER, tenantId },
          ]),
        }).ok,
        badTtl,
      ).toBe(false);
    }

    // Dangerous JWS headers & disallowed typ values rejected with 401
    for (const hdr of [
      { crit: ["exp"] },
      { jku: "https://evil.example/jwks.json" },
      { b64: false },
      { typ: "logout+jwt" },
      { typ: "dpop+jwt" },
    ]) {
      const token = signJwt(makeClaims(), hdr);
      const res = await defaultApp.request("/v1/config/export?format=v1", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status, JSON.stringify(hdr)).toBe(401);
      assertAdminSecurityHeaders(res, JSON.stringify(hdr));
    }
  });

  it("rejects dual credentials with 401 dual_credentials_rejected before invoking any resolver", async () => {
    const resolverSpy = vi.fn(() => ({ actor: "console:usr_1", allowedTenantIds: [tenantId] }));
    const probeApp = new Hono();
    probeApp.get("/admin", adminSession(resolverSpy), (c) => c.json({ ok: true }));

    for (const conflicting of CONFLICTING_ADMIN_CREDENTIAL_HEADERS) {
      for (const value of ["v1=deadbeef", ""]) {
        const res = await probeApp.request("/admin", {
          headers: {
            authorization: "Bearer valid-looking-token",
            [conflicting]: value,
          },
        });
        expect(res.status, `${conflicting}=${JSON.stringify(value)}`).toBe(401);
        expect(await res.json(), conflicting).toEqual({ error: "dual_credentials_rejected" });
        assertAdminSecurityHeaders(res, conflicting);
      }
    }
    expect(resolverSpy).not.toHaveBeenCalled();

    // Unit helper coverage for standard S2S headers
    expect(
      rejectDualCredentials({
        Authorization: "Bearer tok",
        [S2S_HEADER_SIGNATURE]: "0".repeat(64),
      }),
    ).toEqual({ ok: false, status: 401, error: "dual_credentials_rejected" });
    expect(
      rejectDualCredentials({
        Authorization: "Bearer tok",
        [S2S_HEADER_TIMESTAMP]: "1700000000",
        [S2S_HEADER_NONCE]: "nonce-0123456789abcdef",
      }),
    ).toEqual({ ok: false, status: 401, error: "dual_credentials_rejected" });
    expect(rejectDualCredentials({ Authorization: "Bearer tok" })).toEqual({ ok: true });

    // Duplicate / comma-joined Authorization headers and alternate HMAC headers rejected with 401
    for (const badAuth of ["Bearer tok1, Bearer tok2", "Bearer tok1 Bearer tok2"]) {
      const res = await probeApp.request("/admin", {
        headers: { authorization: badAuth },
      });
      expect(res.status, badAuth).toBe(401);
      expect(await res.json(), badAuth).toEqual({ error: "dual_credentials_rejected" });
      assertAdminSecurityHeaders(res, badAuth);
    }
    expect(rejectDualCredentials({ authorization: ["Bearer tok1", "Bearer tok2"] })).toEqual({
      ok: false,
      status: 401,
      error: "dual_credentials_rejected",
    });
    expect(
      rejectDualCredentials({ authorization: "Bearer tok1", Authorization: "Bearer tok2" }),
    ).toEqual({
      ok: false,
      status: 401,
      error: "dual_credentials_rejected",
    });
    for (const hmacHeader of [
      "x-shopify-hmac-sha256",
      "x-console-signature",
      "x-hub-signature",
      "x-hub-signature-256",
    ]) {
      expect(
        rejectDualCredentials({ Authorization: "Bearer tok", [hmacHeader]: "sig" }),
        hmacHeader,
      ).toEqual({
        ok: false,
        status: 401,
        error: "dual_credentials_rejected",
      });
    }
    expect(resolverSpy).not.toHaveBeenCalled();
  });

  it("emits admin security headers on admin 404 responses and authenticates /v1/mcp/* subpaths", async () => {
    const app = buildOidcApp();
    const token = signJwt(makeClaims());
    const authHeaders = { authorization: `Bearer ${token}` };

    // Unauthenticated /v1/mcp subpaths require authentication and emit admin security headers
    for (const mcpPath of ["/v1/mcp/", "/v1/mcp/unknown"]) {
      const unauth = await app.request(mcpPath, { method: "POST", body: "{}" });
      expect(unauth.status, `unauth ${mcpPath}`).toBe(401);
      assertAdminSecurityHeaders(unauth, `unauth ${mcpPath}`);
    }

    // Admin 404 routes emit full admin security headers
    for (const path of [
      "/v1/metrics/unknown",
      "/v1/surveys/summary/unknown",
      "/v1/config/unknown",
      "/v1/analytics/unknown",
      "/v1/experiments/unknown",
      "/v1/debug/unknown",
      "/v1/mcp/unknown",
    ]) {
      const res = await app.request(path, { headers: authHeaders });
      expect(res.status, `404 ${path}`).toBe(404);
      expect(await res.json(), `404 ${path}`).toEqual({ error: "not_found" });
      assertAdminSecurityHeaders(res, `404 ${path}`);
    }
  });

  it("enforces strict canonical HTTPS URL validation and hardened pinnedJwksFetch teardown", async () => {
    const validEnv = {
      CONSOLE_OIDC_ISSUER: ISSUER,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: ORG_ID, storeId: STORE_UUID_LOWER, tenantId },
      ]),
    };

    for (const badIssuer of [
      "http://console.example.test",
      "https://console.example.test:443",
      "https://metadata",
      "https://auth.internal",
      "https://auth.local",
      "https://auth.localdomain",
      "https://router.home.arpa",
      "https://xn--evil.example.com",
      "https://192.0.2.1",
      "https://[2001:db8::1]",
    ]) {
      expect(
        validateConsoleOidcConfig({ ...validEnv, CONSOLE_OIDC_ISSUER: badIssuer }).ok,
        badIssuer,
      ).toBe(false);
    }

    for (const badJwks of [
      `${ISSUER}/../jwks.json`,
      `${ISSUER}/./jwks.json`,
      `${ISSUER}/%2e%2e/jwks.json`,
      `${ISSUER}//jwks.json`,
      `${ISSUER}:443/.well-known/jwks.json`,
    ]) {
      expect(
        validateConsoleOidcConfig({ ...validEnv, CONSOLE_OIDC_JWKS_URL: badJwks }).ok,
        badJwks,
      ).toBe(false);
    }

    // createConsoleOidcResolver refuses non-HTTPS issuer unless allowLoopbackHttp is explicitly true
    expect(() =>
      createConsoleOidcResolver({
        issuer: "http://127.0.0.1:4000",
        audience: AUDIENCE,
        clientId: CLIENT_ID,
        bindings: new Map([[`${ORG_ID}\0${STORE_UUID_LOWER}`, tenantId]]),
      }),
    ).toThrow(/Invalid Console OIDC issuer URL/);
    expect(() =>
      createConsoleOidcResolver({
        issuer: "https://auth.internal",
        audience: AUDIENCE,
        clientId: CLIENT_ID,
        bindings: new Map([[`${ORG_ID}\0${STORE_UUID_LOWER}`, tenantId]]),
      }),
    ).toThrow(/Invalid Console OIDC issuer URL/);

    // pinnedJwksFetch rejects http://, non-canonical URLs, and mismatched DNS IP families
    const fakeForErrors = makeFakeJwksTransport();
    await expect(
      pinnedJwksFetch(
        resolvePublicIpv4,
        fakeForErrors.transport,
      )("http://127.0.0.1:4000/.well-known/jwks.json"),
    ).rejects.toThrow();
    await expect(
      pinnedJwksFetch(
        resolvePublicIpv4,
        fakeForErrors.transport,
      )("https://console.example.test:443/.well-known/jwks.json"),
    ).rejects.toThrow();
    await expect(
      pinnedJwksFetch(
        resolveMismatchedFamily,
        fakeForErrors.transport,
      )("https://console.example.test/.well-known/jwks.json"),
    ).rejects.toThrow();
    expect(fakeForErrors.request.end).not.toHaveBeenCalled();

    // pinnedJwksFetch rejects non-numeric content-length and destroys both req & res
    const fakeBadLength = makeFakeJwksTransport();
    const badLenPending = pinnedJwksFetch(
      resolvePublicIpv4,
      fakeBadLength.transport,
    )("https://console.example.test/.well-known/jwks.json");
    await vi.waitFor(() => expect(fakeBadLength.request.end).toHaveBeenCalled());
    expect(fakeBadLength.options).toMatchObject({
      agent: false,
      rejectUnauthorized: true,
      servername: "console.example.test",
      port: 443,
    });
    const badLenRes = fakeBadLength.respond(200, { "content-length": "not-a-number" });
    expect((await badLenPending).status).toBe(413);
    expect(badLenRes.destroyed).toBe(true);
    expect(fakeBadLength.request.destroy).toHaveBeenCalled();

    // pinnedJwksFetch tears down redirects (>= 300) cleanly
    const fakeRedirect = makeFakeJwksTransport();
    const redirectPending = pinnedJwksFetch(
      resolvePublicIpv4,
      fakeRedirect.transport,
    )("https://console.example.test/.well-known/jwks.json");
    await vi.waitFor(() => expect(fakeRedirect.request.end).toHaveBeenCalled());
    const redirectRes = fakeRedirect.respond(302, { location: "https://evil.example/jwks.json" });
    expect((await redirectPending).status).toBe(302);
    expect(redirectRes.destroyed).toBe(true);
    expect(fakeRedirect.request.destroy).toHaveBeenCalled();
  });

  it("refuses ambiguous dual startup (Console OIDC + static admin tokens) and ignores empty static env values", () => {
    const baseEnv = {
      DATABASE_URL: "postgresql://localhost/test",
      CONVERT_SUBJECT_HASH_KEY: randomUUID(),
      CONVERT_PROVIDER_SECRET: randomUUID(),
      CONSOLE_OIDC_ENABLED: "true",
      CONSOLE_OIDC_ISSUER: ISSUER,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: ORG_ID, storeId: STORE_UUID_LOWER, tenantId },
      ]),
    };

    expect(
      assertUnambiguousAdminAuthMode(
        { CONSOLE_OIDC_ENABLED: "true", CONVERT_ADMIN_TOKEN: "", CONVERT_ADMIN_ACTOR: "   " },
        ["CONVERT_ADMIN_TOKEN", "CONVERT_ADMIN_ACTOR"],
      ),
    ).toEqual({ mode: "oidc", activeStaticKeys: [] });

    for (const staticKey of [
      "CONVERT_ADMIN_TOKEN",
      "CONVERT_ADMIN_ACTOR",
      "CONVERT_ADMIN_TENANT_IDS",
      "CONVERT_ADMIN_TOKENS_JSON",
    ]) {
      expect(() => parseRuntimeEnv({ ...baseEnv, [staticKey]: randomUUID() })).toThrow(
        /cannot be combined/,
      );
    }
  });

  it("applies admin response security headers cleanly while preserving existing Vary tokens", () => {
    const h1 = applyAdminResponseHeaders(new Headers({ vary: "Origin" }));
    expect(h1.get("cache-control")).toBe("private, no-store");
    expect(h1.get("vary")).toBe("Origin, Authorization");
    expect(h1.get("x-content-type-options")).toBe("nosniff");
    expect(h1.get("referrer-policy")).toBe("no-referrer");

    const h2 = applyAdminResponseHeaders({ vary: "*", "cache-control": "public" });
    expect(h2["Cache-Control"]).toBe("private, no-store");
    expect(h2["Vary"]).toBe("*");
    expect(h2["X-Content-Type-Options"]).toBe("nosniff");
    expect(h2["Referrer-Policy"]).toBe("no-referrer");
  });

  it("hardens Node HTTP server keep-alive and headers timeouts in helper and live serveApi", async () => {
    const fake = { keepAliveTimeout: 5_000, headersTimeout: 60_000, requestTimeout: 300_000 };
    hardenNodeHttpServer(fake);
    expect(fake).toEqual({
      keepAliveTimeout: DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
      headersTimeout: DEFAULT_HEADERS_TIMEOUT_MS,
      requestTimeout: DEFAULT_REQUEST_TIMEOUT_MS,
    });
    expect(fake.keepAliveTimeout).toBe(65_000);
    expect(fake.headersTimeout).toBe(66_000);

    expect(() => hardenNodeHttpServer({ ...fake }, { keepAliveTimeoutMs: 500 })).toThrow(
      /keepAliveTimeoutMs/,
    );
    expect(() =>
      hardenNodeHttpServer({ ...fake }, { keepAliveTimeoutMs: 65_000, headersTimeoutMs: 65_000 }),
    ).toThrow(/headersTimeoutMs/);
    expect(() => hardenNodeHttpServer({ ...fake }, { requestTimeoutMs: 0 })).toThrow(
      /requestTimeoutMs/,
    );

    // serveApi validates timeout bounds before binding any socket
    await expect(
      serveApi(h.app, { hostname: "127.0.0.1", port: 0, keepAliveTimeoutMs: 500 }),
    ).rejects.toThrow(/keepAliveTimeoutMs/);
    await expect(
      serveApi(h.app, {
        hostname: "127.0.0.1",
        port: 0,
        keepAliveTimeoutMs: 65_000,
        headersTimeoutMs: 65_000,
      }),
    ).rejects.toThrow(/headersTimeoutMs/);
    await expect(
      serveApi(h.app, { hostname: "127.0.0.1", port: 0, requestTimeoutMs: 0 }),
    ).rejects.toThrow(/requestTimeoutMs/);

    const server = await serveApi(h.app, { hostname: "127.0.0.1", port: 0 });
    try {
      expect(server.keepAliveTimeout).toBe(65_000);
      expect(server.headersTimeout).toBe(66_000);
      expect(server.requestTimeout).toBe(30_000);
    } finally {
      await server.close();
    }
  });
});
