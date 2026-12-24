import { EventEmitter } from "node:events";
import { createServer, type ClientRequest, type IncomingMessage, type Server } from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalJWKSet, SignJWT, type JWK } from "jose";
import { computeProfileDigest, serializeCanonicalProfile } from "@archwayai/convert-config";
import {
  authorizeAdminRequest,
  authorizeAdminToken,
  consoleOidcMode,
  pinnedJwksFetch,
  rejectDualCredentials,
  resetConsoleOidcKeyCache,
  validateConsoleOidcConfig,
  type HttpsTransport,
} from "../src/auth";
import {
  gatewayAuthorization,
  isBlockedIpAddress,
  privateHost,
  readJsonBodyWithLimit,
} from "../src/http";
import { loadReport } from "../src/live-data";
import { loadConfigAudit, loadConfigBaseline, loadWorkspaceProfile } from "../src/plan";
import { sample } from "../src/sample";
import { ConfigView } from "../src/app/config/view";
import { GET as overview } from "../src/app/api/analytics/overview/route";
import { GET as auditRoute } from "../src/app/api/config/audit/route";
import { GET as baselineRoute } from "../src/app/api/config/baseline/route";
import { GET as summary } from "../src/app/api/surveys/summary/route";
import { POST as apply } from "../src/app/api/config/apply/route";
import { POST as plan } from "../src/app/api/config/plan/route";
import { POST as traceOffer } from "../src/app/api/debug/trace-offer/route";
import { POST as promote } from "../src/app/api/experiments/promote-winner/route";
import { POST as sampleSize } from "../src/app/api/analytics/sample-size/route";

const T1 = "2addbd77-1599-4bd3-953b-24a2e136b818";
const T2 = "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11";
const T3 = "c0ffee00-1111-4222-8333-444455556666";
const AUDIENCE = "https://console.example.org/api";
const API = "https://reports.example.org/service";
const APPLY_URL = "https://config.example.com/v1/config/apply";
const BINDINGS = [
  { orgId: "org-1", storeId: "store-1", tenantId: T1 },
  { orgId: "org-1", storeId: "store-2", tenantId: T2 },
  { orgId: "org-2", storeId: "store-3", tenantId: T3 },
];
const digest = computeProfileDigest(sample);

const keyPair = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyA = keyPair();
const keyB = keyPair();
const keyForged = keyPair();
const publicJwk = (key: KeyObject, kid: string): JWK => ({
  ...(key.export({ format: "jwk" }) as JWK),
  kid,
  alg: "RS256",
  use: "sig",
});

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
const MIXED_PRIVATE_ANSWER = [
  { address: "93.184.216.34", family: 4 as const },
  { address: "169.254.169.254", family: 4 as const },
] as const;
const MISMATCHED_FAMILY_ANSWER = [{ address: "93.184.216.34", family: 6 as const }] as const;
const resolvePublicIpv4 = async () => PUBLIC_IPV4_ANSWER;
const resolveMixedPrivate = async () => MIXED_PRIVATE_ANSWER;
const resolveMismatchedFamily = async () => MISMATCHED_FAMILY_ANSWER;

// ---- ephemeral JWKS issuer on 127.0.0.1:0 ----
let server: Server;
let issuer: string;
let jwksKeys: object[] = [];
let jwksMode: "ok" | "error" | "garbage" | "redirect" = "ok";
let jwksHits = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url !== "/.well-known/jwks.json") return void response.writeHead(404).end();
    jwksHits++;
    if (jwksMode === "error") return void response.writeHead(500).end("down");
    if (jwksMode === "redirect")
      return void response.writeHead(302, { location: "http://127.0.0.1:1/x" }).end();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(jwksMode === "garbage" ? "{not json" : JSON.stringify({ keys: jwksKeys }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

// ---- token factory ----
type Claims = Record<string, unknown>;
const now = () => Math.floor(Date.now() / 1000);
const claims = (over: Claims = {}, omit: string[] = []): Claims => {
  const base: Claims = {
    iss: issuer,
    aud: AUDIENCE,
    sub: "user-1",
    azp: "archway-console",
    actor_kind: "person",
    org_id: "org-1",
    org_role: "owner",
    store_id: "store-1",
    iat: now(),
    exp: now() + 300,
    ...over,
  };
  for (const key of omit) delete base[key];
  return base;
};
const sign = (
  payload: Claims,
  { key = keyA.privateKey, kid = "kid-a" }: { key?: KeyObject; kid?: string } = {},
) => new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid }).sign(key);
const mint = async (over: Claims = {}, omit: string[] = []) => sign(claims(over, omit));
const bearer = (token: string) => `Bearer ${token}`;
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

// ---- environment + upstream spy ----
const upstream = vi.fn<typeof fetch>();
const realFetch = globalThis.fetch;
const reports = {
  "analytics/overview": {
    tenantId: T1,
    days: 30,
    currencyCode: "USD",
    activeExperimentsCount: 0,
    incrementalRevenueCents: 0,
    surveyImpressions: 0,
    surveyResponses: 0,
    surveyResponseRate: null,
    experiments: [],
  },
  "surveys/summary": { tenantId: T1, days: 30, surveys: [] },
};
const exportBody = { tenantId: T1, version: 1, digest, profile: sample };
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
const traceResult = {
  tenantActive: true,
  rulesetId: "pairings",
  wouldServe: false,
  catalogSource: "host",
  catalogSize: 0,
  edgeSource: "live",
  offers: [],
  bindingDrops: [],
  trace: { rules: [] },
};
const sizeResult = { controlExposures: 1000, treatmentExposures: 1000, totalExposures: 2000 };

/** Answers each upstream business call with a body for the tenant that the call itself names. */
function respond(input: string, init?: RequestInit) {
  const url = new URL(input);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  const tenantId = url.searchParams.get("tenantId") ?? body.tenantId ?? T1;
  if (url.pathname.endsWith("/analytics/overview"))
    return Response.json({ ...reports["analytics/overview"], tenantId });
  if (url.pathname.endsWith("/surveys/summary"))
    return Response.json({ ...reports["surveys/summary"], tenantId });
  if (url.pathname.endsWith("/config/export")) return Response.json({ ...exportBody, tenantId });
  if (url.pathname.endsWith("/config/audit")) return Response.json({ tenantId, entries: [] });
  if (url.pathname.endsWith("/debug/trace-offer"))
    return Response.json({ ...traceResult, tenantId });
  if (url.pathname.endsWith("/config/apply"))
    return Response.json({ applied: false, noOp: false, dryRun: true, version: 2, digest });
  if (url.pathname.endsWith("/promote-winner"))
    return Response.json({
      status: "concluded",
      experimentKey: body.experimentKey,
      winnerVariantKey: body.winnerVariantKey,
    });
  if (url.pathname.endsWith("/analytics/sample-size")) return Response.json(sizeResult);
  return new Response("unexpected", { status: 500 });
}

function oidcEnv(over: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: issuer,
    CONSOLE_OIDC_AUDIENCE: AUDIENCE,
    CONSOLE_OIDC_CLIENT_ID: "archway-console",
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(BINDINGS),
    CONVERT_API_URL: API,
    CONVERT_CONFIG_APPLY_URL: APPLY_URL,
    ...over,
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

beforeEach(() => {
  resetConsoleOidcKeyCache();
  jwksKeys = [publicJwk(keyA.publicKey, "kid-a")];
  jwksMode = "ok";
  jwksHits = 0;
  upstream.mockReset();
  upstream.mockImplementation(async (input, init) => respond(String(input), init));
  // Only the loopback JWKS endpoint is reachable for real; every other call is a business call and is recorded.
  vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    String(input).endsWith("/.well-known/jwks.json")
      ? realFetch(input, init)
      : upstream(input, init),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const ORIGIN = "https://console.example.org";
const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, { headers });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const withToken = (token: string, extra: Record<string, string> = {}) => ({
  authorization: bearer(token),
  ...extra,
});

const bindings = (value: unknown) => ({
  CONSOLE_OIDC_STORE_BINDINGS_JSON: typeof value === "string" ? value : JSON.stringify(value),
});
const sentHeaders = (init?: RequestInit) => (init?.headers ?? {}) as Record<string, string>;

const applyBody = { profile: sample, expectedVersion: 1, expectedDigest: digest, dryRun: true };
const promoteBody = { experimentKey: "pair", winnerVariantKey: "variant" };
const sizeBody = { baselineRate: 0.05, mdeRelative: 0.1 };

/** Every API route, invoked with a given set of headers. */
const routes: [string, (headers: Record<string, string>) => Promise<Response>][] = [
  ["overview", async (h) => overview(get("/api/analytics/overview", h))],
  ["surveys/summary", async (h) => summary(get("/api/surveys/summary", h))],
  ["config/apply", (h) => apply(post("/api/config/apply", applyBody, h))],
  ["config/baseline", (h) => baselineRoute(get("/api/config/baseline", h))],
  ["config/audit", (h) => auditRoute(get("/api/config/audit", h))],
  ["trace-offer", (h) => traceOffer(post("/api/debug/trace-offer", traceBody, h))],
  ["config/plan", (h) => plan(post("/api/config/plan", sample, h))],
  ["promote-winner", (h) => promote(post("/api/experiments/promote-winner", promoteBody, h))],
  ["sample-size", (h) => sampleSize(post("/api/analytics/sample-size", sizeBody, h))],
];

async function expectDenied(
  make: () => Promise<string>,
  status: number,
  headers: Record<string, string> = {},
) {
  const token = await make();
  const response = await overview(get("/api/analytics/overview", withToken(token, headers)));
  expect(response.status).toBe(status);
  expect(upstream).not.toHaveBeenCalled();
}

const sameOrigin = { "sec-fetch-site": "same-origin" };
const postSize = (body: unknown, headers: Record<string, string> = {}) =>
  sampleSize(post("/api/analytics/sample-size", body, { ...sameOrigin, ...headers }));

describe("flag parsing and config validation", () => {
  it("treats unset and false as off and every other value as malformed", () => {
    expect(consoleOidcMode({})).toBe("off");
    expect(consoleOidcMode({ CONSOLE_OIDC_ENABLED: "false" })).toBe("off");
    expect(consoleOidcMode({ CONSOLE_OIDC_ENABLED: "true" })).toBe("on");
    for (const value of ["TRUE", "1", "yes", "True", " true", "on"])
      expect(consoleOidcMode({ CONSOLE_OIDC_ENABLED: value })).toBe("invalid");
  });

  const good = {
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: "https://auth.example.org",
    CONSOLE_OIDC_AUDIENCE: "https://console.example.org/api",
    CONSOLE_OIDC_CLIENT_ID: "archway-console",
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(BINDINGS),
    NODE_ENV: "production",
  };

  it("accepts a canonical configuration and normalizes tenant ids", () => {
    const result = validateConsoleOidcConfig({
      ...good,
      ...bindings([{ orgId: "o", storeId: "s", tenantId: T1.toUpperCase() }]),
    });
    expect(result).toMatchObject({ ok: true, config: { issuer: good.CONSOLE_OIDC_ISSUER } });
    expect(result.ok && result.config.bindings.get("o\0s")).toBe(T1);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["issuer missing", { CONSOLE_OIDC_ISSUER: undefined }],
    ["issuer trailing slash", { CONSOLE_OIDC_ISSUER: "https://auth.example.org/" }],
    ["issuer with path", { CONSOLE_OIDC_ISSUER: "https://auth.example.org/api/auth" }],
    ["issuer query", { CONSOLE_OIDC_ISSUER: "https://auth.example.org?x=1" }],
    ["issuer fragment", { CONSOLE_OIDC_ISSUER: "https://auth.example.org#x" }],
    ["issuer credentials", { CONSOLE_OIDC_ISSUER: "https://u:p@auth.example.org" }],
    ["issuer plain http", { CONSOLE_OIDC_ISSUER: "http://auth.example.org" }],
    ["issuer private ip", { CONSOLE_OIDC_ISSUER: "https://10.0.0.5" }],
    ["issuer metadata ip", { CONSOLE_OIDC_ISSUER: "https://169.254.169.254" }],
    ["issuer loopback http in production", { CONSOLE_OIDC_ISSUER: "http://127.0.0.1:4000" }],
    ["issuer loopback https", { CONSOLE_OIDC_ISSUER: "https://127.0.0.1:4000" }],
    ["issuer garbage", { CONSOLE_OIDC_ISSUER: "not a url" }],
    ["audience missing", { CONSOLE_OIDC_AUDIENCE: undefined }],
    ["audience query", { CONSOLE_OIDC_AUDIENCE: "https://console.example.org/api?x=1" }],
    ["audience fragment", { CONSOLE_OIDC_AUDIENCE: "https://console.example.org/api#x" }],
    ["audience credentials", { CONSOLE_OIDC_AUDIENCE: "https://u@console.example.org/api" }],
    ["audience double slash", { CONSOLE_OIDC_AUDIENCE: "https://console.example.org//api" }],
    ["audience trailing slash", { CONSOLE_OIDC_AUDIENCE: "https://console.example.org/api/" }],
    ["audience http", { CONSOLE_OIDC_AUDIENCE: "http://console.example.org/api" }],
    ["client id missing", { CONSOLE_OIDC_CLIENT_ID: undefined }],
    ["client id blank", { CONSOLE_OIDC_CLIENT_ID: "  " }],
    ["bindings missing", { CONSOLE_OIDC_STORE_BINDINGS_JSON: undefined }],
    ["bindings malformed json", bindings("{nope")],
    ["bindings object", bindings({ orgId: "o", storeId: "s", tenantId: T1 })],
    ["bindings empty", bindings([])],
    ["bindings bad org", bindings([{ orgId: "o r g", storeId: "s", tenantId: T1 }])],
    ["bindings bad store", bindings([{ orgId: "o", storeId: "s".repeat(129), tenantId: T1 }])],
    ["bindings bad tenant", bindings([{ orgId: "o", storeId: "s", tenantId: "tenant-1" }])],
    ["bindings missing tenant", bindings([{ orgId: "o", storeId: "s" }])],
    ["bindings extra key", bindings([{ orgId: "o", storeId: "s", tenantId: T1, x: 1 }])],
    ["bindings null entry", bindings([null])],
    [
      "bindings duplicate pair",
      bindings([
        { orgId: "o", storeId: "s", tenantId: T1 },
        { orgId: "o", storeId: "s", tenantId: T2 },
      ]),
    ],
  ])("rejects %s", (_name, over) => {
    expect(validateConsoleOidcConfig({ ...good, ...over })).toEqual({
      ok: false,
      error: "console_oidc_unconfigured",
    });
  });

  it("allows loopback http only for tests or the explicit dev flag outside production", () => {
    const loopback = { ...good, CONSOLE_OIDC_ISSUER: "http://127.0.0.1:4000" };
    const devFlag = { ...loopback, CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true" };
    expect(validateConsoleOidcConfig({ ...loopback, NODE_ENV: "test" }).ok).toBe(true);
    expect(validateConsoleOidcConfig({ ...devFlag, NODE_ENV: "development" }).ok).toBe(true);
    expect(validateConsoleOidcConfig({ ...devFlag, NODE_ENV: undefined }).ok).toBe(true);
    expect(validateConsoleOidcConfig(devFlag)).toEqual({
      ok: false,
      error: "console_oidc_unconfigured",
    });
    expect(validateConsoleOidcConfig(loopback).ok).toBe(false);
    expect(
      validateConsoleOidcConfig({
        ...loopback,
        NODE_ENV: "test",
        CONSOLE_OIDC_ISSUER: "http://127.0.0.1",
      }).ok,
    ).toBe(false);
    expect(
      validateConsoleOidcConfig({
        ...good,
        CONSOLE_OIDC_AUDIENCE: "http://localhost:3000/api",
        NODE_ENV: "test",
      }).ok,
    ).toBe(true);
  });
});

describe("unconfigured or malformed OIDC fails closed with 503 and no fallback", () => {
  const broken: [string, Record<string, string | undefined>][] = [
    ["malformed flag", { CONSOLE_OIDC_ENABLED: "yes" }],
    ["missing issuer", { CONSOLE_OIDC_ISSUER: undefined }],
    ["missing audience", { CONSOLE_OIDC_AUDIENCE: undefined }],
    ["missing client id", { CONSOLE_OIDC_CLIENT_ID: undefined }],
    ["missing bindings", { CONSOLE_OIDC_STORE_BINDINGS_JSON: undefined }],
    ["empty bindings", { CONSOLE_OIDC_STORE_BINDINGS_JSON: "[]" }],
    ["malformed bindings", { CONSOLE_OIDC_STORE_BINDINGS_JSON: "{" }],
    ["legacy tenant present", { CONSOLE_OIDC_ISSUER: undefined, CONVERT_TENANT_ID: T1 }],
  ];

  it.each(broken)("%s: every route returns 503 even with a valid token", async (_n, over) => {
    const token = await mint();
    oidcEnv(over);
    for (const [name, call] of routes) {
      const response = await call(withToken(token));
      expect(response.status, name).toBe(503);
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(jwksHits).toBe(0);
  });

  it.each(broken)("%s: loaders never fall back to preview", async (_n, over) => {
    const token = bearer(await mint());
    oidcEnv(over);
    expect(await loadReport("analytics/overview", token)).toMatchObject({ source: "error" });
    expect(await loadReport("surveys/summary", null)).toMatchObject({ source: "error" });
    expect(await loadConfigBaseline(token)).toMatchObject({ source: "unavailable", status: 503 });
    expect(await loadWorkspaceProfile(token)).toMatchObject({ source: "error" });
    expect(await loadConfigAudit(token)).toMatchObject({ source: "error", status: 503 });
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("token verification (negative first)", () => {
  beforeEach(() => oidcEnv());

  it("rejects a missing, non-bearer or malformed Authorization header", async () => {
    for (const headers of [
      {},
      { authorization: "Basic abc" },
      { authorization: "Bearer" },
      { authorization: "Bearer a b" },
      { authorization: "Bearer not-a-jwt" },
      { authorization: `Bearer ${"a".repeat(9000)}` },
    ])
      expect((await overview(get("/api/analytics/overview", headers))).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects the wrong issuer", async () =>
    expectDenied(() => mint({ iss: "https://evil.example.org" }), 401));
  it("rejects a missing issuer", async () => expectDenied(() => mint({}, ["iss"]), 401));
  it("rejects an invalid signature", async () =>
    expectDenied(() => sign(claims(), { key: keyForged.privateKey }), 401));
  it("rejects alg none", async () =>
    expectDenied(async () => `${b64({ alg: "none", typ: "JWT" })}.${b64(claims())}.`, 401));
  it("rejects HS256 even when signed with the public key material", async () =>
    expectDenied(
      () =>
        new SignJWT(claims())
          .setProtectedHeader({ alg: "HS256", kid: "kid-a" })
          .sign(new TextEncoder().encode("x".repeat(48))),
      401,
    ));
  it("rejects ES256", async () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
    await expectDenied(
      () =>
        new SignJWT(claims())
          .setProtectedHeader({ alg: "ES256", kid: "kid-a" })
          .sign(ec.privateKey),
      401,
    );
  });
  it("rejects an unknown kid", async () =>
    expectDenied(() => sign(claims(), { kid: "kid-unknown" }), 401));
  it("rejects an expired token", async () => expectDenied(() => mint({ exp: now() - 120 }), 401));
  it("rejects a token without exp", async () => expectDenied(() => mint({}, ["exp"]), 401));
  it("rejects a non-numeric exp", async () => expectDenied(() => mint({ exp: "soon" }), 401));
  it("rejects nbf beyond the 30 second skew", async () =>
    expectDenied(() => mint({ nbf: now() + 120 }), 401));
  it("rejects iat in the future beyond the skew", async () =>
    expectDenied(() => mint({ iat: now() + 120 }), 401));
  it("rejects a missing, blank or non-string sub", async () => {
    await expectDenied(() => mint({}, ["sub"]), 401);
    await expectDenied(() => mint({ sub: "  " }), 401);
    await expectDenied(() => mint({ sub: 7 }), 401);
  });
  it("rejects unrelated audiences, strings and arrays alike", async () => {
    await expectDenied(() => mint({ aud: "https://other.example.org/api" }), 401);
    await expectDenied(() => mint({ aud: [`${issuer}/api/auth/oauth2/userinfo`] }), 401);
    await expectDenied(() => mint({}, ["aud"]), 401);
  });

  it("binds tokens to the configured client id via azp and/or client_id", async () => {
    await expectDenied(() => mint({}, ["azp"]), 403);
    await expectDenied(() => mint({ azp: "other-client" }), 403);
    await expectDenied(() => mint({ azp: undefined, client_id: "other-client" }), 403);
    await expectDenied(() => mint({ client_id: "other-client" }), 403);
    await expectDenied(() => mint({ azp: "other-client", client_id: "archway-console" }), 403);
    await expectDenied(() => mint({ azp: 7 }), 403);
  });

  it("denies non-person actors and non-operator roles with 403", async () => {
    await expectDenied(() => mint({ actor_kind: "agent" }), 403);
    await expectDenied(() => mint({ actor_kind: "service" }), 403);
    await expectDenied(() => mint({}, ["actor_kind"]), 403);
    await expectDenied(() => mint({ org_role: "member" }), 403);
    await expectDenied(() => mint({ org_role: "viewer" }), 403);
    await expectDenied(() => mint({}, ["org_role"]), 403);
    await expectDenied(() => mint({}, ["org_id"]), 403);
    await expectDenied(() => mint({ org_id: "bad org!" }), 403);
    await expectDenied(() => mint({ org_id: 12 }), 403);
  });

  it("denies a missing or malformed store_id with 403 and zero tenant data", async () => {
    await expectDenied(() => mint({}, ["store_id"]), 403);
    await expectDenied(() => mint({ store_id: "" }), 403);
    await expectDenied(() => mint({ store_id: "bad store" }), 403);
    await expectDenied(() => mint({ store_id: ["store-1"] }), 403);
  });

  it("denies a missing store_id even with one binding and a legacy tenant configured", async () => {
    vi.stubEnv(
      "CONSOLE_OIDC_STORE_BINDINGS_JSON",
      JSON.stringify([{ orgId: "org-1", storeId: "store-1", tenantId: T1 }]),
    );
    vi.stubEnv("CONVERT_TENANT_ID", T1);
    const token = await mint({}, ["store_id"]);
    for (const [name, call] of routes)
      expect((await call(withToken(token))).status, name).toBe(403);
    expect(await loadReport("analytics/overview", bearer(token))).toMatchObject({
      source: "error",
    });
    expect(await loadConfigBaseline(bearer(token))).toMatchObject({
      source: "unavailable",
      status: 403,
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("denies a missing store_id with multiple bindings", async () => {
    await expectDenied(() => mint({}, ["store_id"]), 403);
  });

  it("denies unknown and crossed (org_id, store_id) pairs", async () => {
    await expectDenied(() => mint({ store_id: "store-9" }), 403);
    await expectDenied(() => mint({ org_id: "org-9" }), 403);
    await expectDenied(() => mint({ org_id: "org-2", store_id: "store-1" }), 403); // crossed
    await expectDenied(() => mint({ org_id: "org-1", store_id: "store-3" }), 403); // crossed
    await expectDenied(() => mint({ org_id: "ORG-1" }), 403); // case-sensitive
  });

  it("ignores forged org/store/tenant hints in headers and query", async () => {
    const hints = {
      "x-console-org-id": "org-1",
      "x-store-id": "store-1",
      "x-archway-tenant-id": T1,
    };
    const incomplete = await mint({}, ["store_id"]);
    for (const [name, call] of routes) {
      const response = await call(withToken(incomplete, hints));
      expect(response.status, name).toBe(403);
      expect(await response.json(), name).toEqual({ error: "store_selection_required" });
      expect(response.headers.get("cache-control"), name).toBe("private, no-store");
      expect(response.headers.get("vary"), name).toBe("Authorization");
      expect(response.headers.get("x-content-type-options"), name).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), name).toBe("no-referrer");
    }
    const forged = await overview(
      get("/api/analytics/overview?org_id=org-1&store_id=store-1", withToken(incomplete, hints)),
    );
    expect(forged.status).toBe(403);
    expect(await forged.json()).toEqual({ error: "store_selection_required" });
    // Hints that disagree with a verified token do not steer the tenant either.
    const verified = await mint({ store_id: "store-1" });
    const response = await overview(
      get("/api/analytics/overview?org_id=org-2&store_id=store-3", {
        ...withToken(verified),
        "x-console-org-id": "org-2",
        "x-store-id": "store-3",
        "x-archway-tenant-id": T3,
      }),
    );
    expect(response.status).toBe(200);
    expect(new URL(String(upstream.mock.calls[0]![0])).searchParams.get("tenantId")).toBe(T1);
  });

  it("rejects dual credentials (Bearer + S2S/HMAC headers) with 401 before touching JWKS or upstream", async () => {
    const token = await mint();
    for (const conflicting of [
      { "x-archway-signature": "deadbeef" },
      { "x-archway-timestamp": String(now()) },
      { "x-archway-s2s-signature": "0".repeat(64) },
      { "x-archway-s2s-timestamp": String(now()) },
      { "x-archway-s2s-nonce": "nonce-0123456789abcdef" },
      { "x-admin-token": "static-token" },
    ]) {
      for (const [name, call] of routes) {
        const res = await call(withToken(token, conflicting));
        expect(res.status, `${name} ${Object.keys(conflicting)[0]}`).toBe(401);
        expect(await res.json(), name).toEqual({ error: "dual_credentials_rejected" });
        expect(res.headers.get("cache-control"), name).toBe("private, no-store");
        expect(res.headers.get("vary"), name).toBe("Authorization");
        expect(res.headers.get("x-content-type-options"), name).toBe("nosniff");
        expect(res.headers.get("referrer-policy"), name).toBe("no-referrer");
      }
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(jwksHits).toBe(0);
  });

  it("enforces archway.console-app.v1 OIDC hardening: store_ids[], store_role without store_id, TTL <= 3600, human actor_kind, and UUID store_id canonicalization", async () => {
    // Plural store_ids rejected with 403 forbidden
    const plural = await overview(
      get("/api/analytics/overview", withToken(await mint({ store_ids: ["store-1"] }))),
    );
    expect(plural.status).toBe(403);
    expect(await plural.json()).toEqual({ error: "forbidden" });

    // store_role without store_id rejected with 403 forbidden (not store_selection_required)
    const orphanRole = await overview(
      get("/api/analytics/overview", withToken(await mint({ store_role: "admin" }, ["store_id"]))),
    );
    expect(orphanRole.status).toBe(403);
    expect(await orphanRole.json()).toEqual({ error: "forbidden" });

    // Retired actor_kind: "human" rejected
    await expectDenied(() => mint({ actor_kind: "human" }), 403);

    // Excessive TTL (> 3600s) and missing iat rejected with 401
    await expectDenied(() => mint({ iat: now(), exp: now() + 3601 }), 401);
    await expectDenied(() => mint({}, ["iat"]), 401);
    await expectDenied(() => mint({ iat: now(), exp: now() }), 401);

    // Static admin secret env alongside OIDC fails closed with 503
    vi.stubEnv("CONVERT_ADMIN_TOKEN", "static-secret-0123456789");
    expect((await overview(get("/api/analytics/overview", withToken(await mint())))).status).toBe(
      503,
    );
    vi.stubEnv("CONVERT_ADMIN_TOKEN", undefined);

    // Uppercase UUID store_id canonicalizes to lowercase and sets console:<sub> actor
    const STORE_UUID = "11111111-1111-4111-8111-ABCDEF123456";
    vi.stubEnv(
      "CONSOLE_OIDC_STORE_BINDINGS_JSON",
      JSON.stringify([{ orgId: "org-1", storeId: STORE_UUID, tenantId: T1.toUpperCase() }]),
    );
    const uuidToken = await mint({ store_id: STORE_UUID, store_role: "admin" });
    const granted = await authorizeAdminToken(uuidToken);
    expect(granted).toMatchObject({
      kind: "granted",
      principal: {
        actor: "console:user-1",
        storeId: STORE_UUID.toLowerCase(),
        tenantId: T1,
      },
    });
  });

  it("only lets ?tenantId= narrow to the bound tenant", async () => {
    const token = await mint();
    const mismatch = await overview(
      get(`/api/analytics/overview?tenantId=${T2}`, withToken(token)),
    );
    expect(mismatch.status).toBe(403);
    expect(
      (await overview(get("/api/analytics/overview?tenantId=", withToken(token)))).status,
    ).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    const narrowed = await overview(
      get(`/api/analytics/overview?tenantId=${T1.toUpperCase()}`, withToken(token)),
    );
    expect(narrowed.status).toBe(200);
  });

  it("rejects cross-origin requests with 403 before touching the issuer or upstream", async () => {
    const token = await mint();
    for (const extra of [
      { origin: "https://evil.example.org" },
      { "sec-fetch-site": "cross-site" },
    ])
      for (const [name, call] of routes)
        expect((await call(withToken(token, extra))).status, name).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    expect(jwksHits).toBe(0);
  });

  it("returns 503 when the JWKS endpoint is down, redirects, or serves garbage", async () => {
    const token = await mint();
    for (const mode of ["error", "garbage", "redirect"] as const) {
      resetConsoleOidcKeyCache();
      jwksMode = mode;
      for (const [name, call] of routes)
        expect((await call(withToken(token))).status, `${mode} ${name}`).toBe(503);
    }
    expect(await loadReport("analytics/overview", bearer(token))).toMatchObject({
      source: "error",
    });
    expect(await loadConfigBaseline(bearer(token))).toMatchObject({
      source: "unavailable",
      status: 503,
    });
    expect(await loadWorkspaceProfile(bearer(token))).toMatchObject({ source: "error" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns 503 when the issuer is unreachable", async () => {
    const token = await mint();
    vi.stubEnv("CONSOLE_OIDC_ISSUER", "http://127.0.0.1:1");
    // Token iss no longer matches, but the outage must surface before any claim is trusted.
    expect((await overview(get("/api/analytics/overview", withToken(token)))).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not hammer the issuer on repeated unknown kids", async () => {
    for (let i = 0; i < 4; i++) {
      const token = await sign(claims(), { kid: `ghost-${i}` });
      expect((await overview(get("/api/analytics/overview", withToken(token)))).status).toBe(401);
    }
    expect(jwksHits).toBe(1);
  });
});

describe("zero silent downgrade when OIDC is enabled", () => {
  it("never returns preview or sample data without settings, token or access", async () => {
    oidcEnv({ CONVERT_API_URL: undefined, CONVERT_CONFIG_APPLY_URL: undefined });
    const token = bearer(await mint());
    expect(await loadReport("analytics/overview", token)).toMatchObject({ source: "error" });
    expect(await loadReport("surveys/summary", null)).toMatchObject({ source: "error" });
    expect(await loadConfigBaseline(token)).toMatchObject({
      source: "unavailable",
      status: 503,
      applyEnabled: false,
    });
    expect(await loadConfigBaseline(null)).toMatchObject({ source: "unavailable", status: 401 });
    expect(await loadWorkspaceProfile(token)).toMatchObject({ source: "error" });
    expect(await loadWorkspaceProfile(null)).toMatchObject({ source: "error" });
    const planned = await plan(post("/api/config/plan", sample, withToken(token.slice(7))));
    expect(planned.status).toBe(503);
    const unauthenticated = await plan(post("/api/config/plan", sample));
    expect(unauthenticated.status).toBe(401);
    for (const headers of [{} as Record<string, string>, withToken(token.slice(7))]) {
      const size = await sampleSize(post("/api/analytics/sample-size", sizeBody, headers));
      expect(size.status).toBe(headers.authorization ? 503 : 401);
      expect(await size.json()).not.toHaveProperty("source");
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("unavailable baselines expose no sample profile content", async () => {
    oidcEnv();
    const baseline = await loadConfigBaseline(null);
    expect(baseline.source).toBe("unavailable");
    expect(baseline).not.toHaveProperty("profile");
    expect(baseline.applyEnabled).toBe(false);
  });

  it("maps upstream failures to errors, not previews", async () => {
    oidcEnv();
    const token = bearer(await mint());
    upstream.mockImplementation(async () => new Response("nope", { status: 500 }));
    expect(await loadReport("analytics/overview", token)).toMatchObject({ source: "error" });
    expect(await loadConfigBaseline(token)).toMatchObject({ source: "unavailable", status: 502 });
    expect(await loadWorkspaceProfile(token)).toMatchObject({ source: "error" });
    const planned = await plan(post("/api/config/plan", sample, withToken(token.slice(7))));
    expect(planned.status).toBe(502);
  });
});

describe("authorized access (positive)", () => {
  beforeEach(() => oidcEnv());

  it.each(["owner", "admin"])(
    "serves %s on every route with the exact bound tenant",
    async (role) => {
      const token = await mint({ org_role: role, store_id: "store-2" });
      const headers = withToken(token, {
        cookie: "console_session=secret",
        "sec-fetch-site": "same-origin",
        "x-store-id": "store-1",
      });
      for (const [name, call] of routes) {
        upstream.mockClear();
        const response = await call(headers);
        expect(response.status, name).toBe(200);
        expect(upstream, name).toHaveBeenCalled();
        for (const [input, init] of upstream.mock.calls) {
          const url = new URL(String(input));
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          expect(url.searchParams.get("tenantId") ?? body.tenantId, name).toBe(T2);
          expect(init?.redirect).toBe("error");
          // Only the verified bearer is forwarded: no cookie, no service token.
          expect(Object.keys(sentHeaders(init)), name).not.toContain("cookie");
          expect(sentHeaders(init).authorization, name).toBe(bearer(token));
          expect(init?.signal, name).toBeInstanceOf(AbortSignal);
        }
      }
    },
  );

  it("returns the right payload shapes", async () => {
    const token = await mint();
    const headers = withToken(token);
    expect(await (await overview(get("/api/analytics/overview", headers))).json()).toMatchObject({
      tenantId: T1,
      days: 30,
    });
    expect(await (await summary(get("/api/surveys/summary", headers))).json()).toMatchObject({
      tenantId: T1,
    });
    expect(
      await (await promote(post("/api/experiments/promote-winner", promoteBody, headers))).json(),
    ).toEqual({
      ...promoteBody,
      status: "concluded",
    });
    expect(await (await plan(post("/api/config/plan", sample, headers))).json()).toMatchObject({
      valid: true,
    });
    expect(
      await (await sampleSize(post("/api/analytics/sample-size", sizeBody, headers))).json(),
    ).toEqual({
      source: "live",
      ...sizeResult,
    });
  });

  it("serves the server loaders for the bound tenant", async () => {
    const token = bearer(await mint({ org_id: "org-2", store_id: "store-3" }));
    expect(await loadReport("analytics/overview", token)).toMatchObject({
      source: "live",
      data: { tenantId: T3 },
    });
    expect(await loadReport("surveys/summary", token)).toMatchObject({
      source: "live",
      data: { tenantId: T3 },
    });
    expect(await loadConfigBaseline(token)).toMatchObject({
      source: "live",
      applyEnabled: true,
      version: 1,
    });
    expect(await loadWorkspaceProfile(token)).toMatchObject({
      source: "live",
      version: 1,
      tenantId: T3,
    });
    expect(await loadConfigAudit(token)).toEqual({
      source: "live",
      tenantId: T3,
      entries: [],
    });
    for (const [input] of upstream.mock.calls)
      expect(new URL(String(input)).searchParams.get("tenantId")).toBe(T3);
  });

  it("accepts aud as a string and as an array with the userinfo audience", async () => {
    for (const aud of [AUDIENCE, [`${issuer}/api/auth/oauth2/userinfo`, AUDIENCE]])
      expect(
        (await overview(get("/api/analytics/overview", withToken(await mint({ aud }))))).status,
      ).toBe(200);
  });

  it("accepts client_id alone, azp alone or both agreeing", async () => {
    for (const over of [
      { azp: undefined, client_id: "archway-console" },
      { client_id: "archway-console" },
    ])
      expect(
        (await overview(get("/api/analytics/overview", withToken(await mint(over))))).status,
      ).toBe(200);
  });

  it("accepts small clock skew on nbf and exp", async () => {
    for (const over of [{ nbf: now() + 10 }, { iat: now() - 60, exp: now() - 10 }])
      expect(
        (await overview(get("/api/analytics/overview", withToken(await mint(over))))).status,
      ).toBe(200);
  });

  it("refreshes the JWKS for a rotated kid after the cooldown", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect((await overview(get("/api/analytics/overview", withToken(await mint())))).status).toBe(
      200,
    );
    jwksKeys = [publicJwk(keyB.publicKey, "kid-b")];
    const rotated = await sign(claims(), { key: keyB.privateKey, kid: "kid-b" });
    // Inside the cooldown the new kid stays unknown and the issuer is not hit again.
    expect((await overview(get("/api/analytics/overview", withToken(rotated)))).status).toBe(401);
    expect(jwksHits).toBe(1);
    vi.setSystemTime(Date.now() + 31_000);
    const later = await sign(claims(), { key: keyB.privateKey, kid: "kid-b" });
    expect((await overview(get("/api/analytics/overview", withToken(later)))).status).toBe(200);
    expect(jwksHits).toBe(2);
    // The retired key no longer verifies once the set has rotated.
    expect((await overview(get("/api/analytics/overview", withToken(await mint())))).status).toBe(
      401,
    );
  });

  it("accepts an injected key resolver with zero network", async () => {
    vi.stubGlobal("fetch", () => {
      throw new Error("network is not allowed");
    });
    const jwks = createLocalJWKSet({ keys: [publicJwk(keyA.publicKey, "kid-a")] });
    const env = {
      CONSOLE_OIDC_ENABLED: "true",
      CONSOLE_OIDC_ISSUER: issuer,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: "archway-console",
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(BINDINGS),
      NODE_ENV: "test",
    };
    const granted = await authorizeAdminToken(await mint(), { env, jwks });
    expect(granted).toMatchObject({
      kind: "granted",
      principal: { tenantId: T1, orgId: "org-1", storeId: "store-1", orgRole: "owner" },
    });
    expect(await authorizeAdminToken(await mint({ org_role: "member" }), { env, jwks })).toEqual({
      kind: "denied",
      status: 403,
      error: "forbidden",
    });
    const request = get("/api/analytics/overview", withToken(await mint()));
    expect(await authorizeAdminRequest(request, { env, jwks })).toMatchObject({ kind: "granted" });
  });
});

/** The exact token Console signs; `store` is omitted when no active store resolves. */
const consoleToken = (store: Claims = {}) =>
  new SignJWT({
    iss: issuer,
    aud: [AUDIENCE, `${issuer}/api/auth/oauth2/userinfo`],
    azp: "archway-console",
    client_id: "archway-console",
    sub: "Zq3vT8mLx0RkP5sWn7YcB2hJd9GfA4Ue",
    jti: "Wb7nK2tXs9QeR4yVm1LpC6gHj3DfZ8Ua",
    sid: "Hc6yN1bVt4QwE8rKz2MxS7pLj5DgF0Ua",
    scope: "openid offline_access",
    iat: now(),
    exp: now() + 900,
    actor_kind: "person",
    org_id: "org-1",
    org_role: "owner",
    ...store,
  })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: "kid-a" })
    .sign(keyA.privateKey);

describe("Better Auth 1.7.30 multi-store tokens (Console PR #32)", () => {
  const STORE_A = "11111111-1111-4111-8111-abcdef123456";
  const STORE_B = "22222222-2222-4222-8222-abcdef654321";
  beforeEach(() =>
    oidcEnv(
      bindings([
        { orgId: "org-1", storeId: STORE_A, tenantId: T1 },
        { orgId: "org-1", storeId: STORE_B, tenantId: T2 },
      ]),
    ),
  );

  it.each([
    [STORE_A, "owner", T1],
    [STORE_B, "admin", T2],
  ])("serves store %s with store_role %s on every route", async (store_id, store_role, tenant) => {
    const token = await consoleToken({ store_id, store_role });
    expect(await authorizeAdminToken(token)).toMatchObject({
      kind: "granted",
      principal: {
        actor: "console:Zq3vT8mLx0RkP5sWn7YcB2hJd9GfA4Ue",
        storeId: store_id,
        tenantId: tenant,
      },
    });
    for (const [name, call] of routes)
      expect((await call(withToken(token))).status, name).toBe(200);
  });

  it("requires a store selection once a refreshed token loses store_id", async () => {
    const token = await consoleToken();
    for (const [name, call] of routes) {
      const response = await call(withToken(token));
      expect(response.status, name).toBe(403);
      expect(await response.json(), name).toEqual({ error: "store_selection_required" });
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["viewer", "member"])(
    "refuses store_role %s even for an org owner",
    async (store_role) => {
      const token = await consoleToken({ store_id: STORE_A, store_role });
      expect(await authorizeAdminToken(token)).toEqual({
        kind: "denied",
        status: 403,
        error: "forbidden",
      });
      expect(upstream).not.toHaveBeenCalled();
    },
  );
});

const selection = () => Response.json({ error: "store_selection_required" }, { status: 403 });

describe("upstream 403 store_selection_required passthrough", () => {
  const oversized = JSON.stringify({ error: "store_selection_required", pad: "x".repeat(4096) });
  const fixedForbidden: Record<string, string> = {
    overview: "forbidden",
    "surveys/summary": "forbidden",
    "config/apply": "You do not have permission to modify this tenant.",
    "promote-winner": "promotion_failed",
    "sample-size": "forbidden",
    "config/audit": "forbidden",
    "trace-offer": "forbidden",
  };

  const modes: [string, () => Promise<string>][] = [
    [
      "Console OIDC",
      async () => {
        oidcEnv();
        return mint();
      },
    ],
    [
      "gateway",
      async () => {
        oidcEnv({ CONSOLE_OIDC_ENABLED: "false", CONVERT_TENANT_ID: T1 });
        return "gateway-token";
      },
    ],
  ];

  it.each(modes)("%s: reaches every route and loader", async (_name, setup) => {
    const token = await setup();
    upstream.mockImplementation(async () => selection());
    for (const [name, call] of routes) {
      const response = await call(withToken(token));
      expect(response.status, name).toBe(403);
      expect(await response.json(), name).toEqual({ error: "store_selection_required" });
      expect(response.headers.get("cache-control"), name).toBe("private, no-store");
    }
    const baseline = await loadConfigBaseline(bearer(token));
    expect(baseline).toMatchObject({
      source: "unavailable",
      status: 403,
      error: "store_selection_required",
    });
    expect(baseline).not.toHaveProperty("profile");
    const denied = { source: "error", status: 403, error: "store_selection_required" };
    expect(await loadWorkspaceProfile(bearer(token))).toEqual(denied);
    expect(await loadConfigAudit(bearer(token))).toEqual(denied);
    expect(await loadReport("analytics/overview", bearer(token))).toEqual(denied);
  });

  it.each<[string, () => BodyInit | null]>([
    ["another code", () => JSON.stringify({ error: "leaky upstream detail" })],
    ["a near match", () => JSON.stringify({ error: "store_selection_required " })],
    ["an array", () => JSON.stringify([{ error: "store_selection_required" }])],
    ["null", () => "null"],
    ["invalid JSON", () => "store_selection_required"],
    ["no body", () => null],
    ["an oversized body", () => oversized],
    [
      "a failing body",
      () =>
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.error(new Error("leaky upstream detail")),
        }),
    ],
  ])("maps a 403 with %s to the fixed error", async (_name, body) => {
    oidcEnv();
    const token = await mint();
    upstream.mockImplementation(async () => new Response(body(), { status: 403 }));
    for (const [name, call] of routes) {
      const response = await call(withToken(token));
      if (name === "config/plan" || name === "config/baseline") {
        expect(response.status, name).toBe(502);
        expect(await response.json(), name).toEqual({ error: "api_unavailable" });
      } else {
        expect(response.status, name).toBe(403);
        expect(await response.json(), name).toEqual({ error: fixedForbidden[name] });
      }
    }
  });

  it("cancels non-403 bodies without trusting their error code", async () => {
    oidcEnv();
    const token = await mint();
    for (const [name, call] of routes) {
      const cancelled = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start: (controller) =>
          controller.enqueue(new TextEncoder().encode('{"error":"store_selection_required"}')),
        cancel: cancelled,
      });
      upstream.mockResolvedValueOnce(new Response(body, { status: 503 }));
      const response = await call(withToken(token));
      expect(response.status, name).toBe(502);
      expect(await response.text(), name).not.toContain("store_selection_required");
      expect(cancelled, name).toHaveBeenCalledOnce();
    }
  });
});

describe("flag off preserves existing behavior", () => {
  for (const flag of [undefined, "false", ""]) {
    it(`CONSOLE_OIDC_ENABLED=${JSON.stringify(flag)} keeps preview, local and pilot paths`, async () => {
      vi.stubEnv("CONSOLE_OIDC_ENABLED", flag);
      vi.stubEnv("CONSOLE_OIDC_ISSUER", undefined);
      vi.stubEnv("CONVERT_API_URL", undefined);
      vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
      vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
      vi.stubEnv("CONVERT_TENANT_ID", undefined);
      // Preview: no API configured means sample data, as before.
      expect(await loadReport("analytics/overview", null)).toEqual({ source: "preview" });
      expect(await loadConfigBaseline(null)).toMatchObject({ source: "sample" });
      expect(await loadWorkspaceProfile(null)).toMatchObject({ source: "preview" });
      expect(await loadConfigAudit(null)).toEqual({ source: "preview" });
      expect(await authorizeAdminRequest(get("/x"))).toEqual({ kind: "disabled" });
      // Pilot: gateway authorization plus CONVERT_TENANT_ID, no JWT verification at all.
      vi.stubEnv("CONVERT_API_URL", API);
      vi.stubEnv("CONVERT_TENANT_ID", T1);
      const opaque = "gateway-user-credential";
      const response = await overview(get("/api/analytics/overview", withToken(opaque)));
      expect(response.status).toBe(200);
      const [input, init] = upstream.mock.calls[0]!;
      expect(new URL(String(input)).searchParams.get("tenantId")).toBe(T1);
      expect(sentHeaders(init).authorization).toBe(bearer(opaque));
      expect(await loadReport("analytics/overview", bearer(opaque))).toMatchObject({
        source: "live",
      });
      expect((await overview(get("/api/analytics/overview"))).status).toBe(401);
      expect(jwksHits).toBe(0);
    });
  }
});

const useGateway = () => {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
  vi.stubEnv("CONVERT_API_URL", API);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", APPLY_URL);
  vi.stubEnv("CONVERT_TENANT_ID", T1);
};

const callBaseline = (headers: Record<string, string>, query = "") =>
  baselineRoute(get("/api/config/baseline" + query, headers));

describe("GET /api/config/baseline", () => {
  const secret = "gateway-user-credential";

  it("returns the live profile without echoing the caller's credential", async () => {
    useGateway();
    upstream.mockImplementation(async () =>
      Response.json({ tenantId: T1, version: 7, digest, profile: sample }),
    );
    const response = await callBaseline(withToken(secret));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const text = await response.text();
    expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toEqual({
      source: "live",
      version: 7,
      digest,
      profile: JSON.parse(JSON.stringify(sample)),
      canonicalProfile: serializeCanonicalProfile(sample),
      applyEnabled: true,
      shopDomain: "example.myshopify.com",
      tenantId: T1,
    });
  });

  it("refuses anonymous and cross-origin callers before calling upstream", async () => {
    useGateway();
    const anonymous = await callBaseline(sameOrigin);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ error: "unauthorized" });
    const foreign = await callBaseline(withToken(secret, { origin: "https://evil.example.org" }));
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "cross_origin" });
    expect(foreign.headers.get("cache-control")).toBe("private, no-store");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("never answers a configured store with the sample profile", async () => {
    useGateway();
    upstream.mockImplementation(async () => new Response(null, { status: 500 }));
    const down = await callBaseline(withToken(secret));
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: "api_unavailable" });
    // Half-configured: an API URL without a tenant still counts as live.
    vi.stubEnv("CONVERT_TENANT_ID", undefined);
    expect((await callBaseline(withToken(secret))).status).toBe(502);
  });

  it("refuses a baseline request pinned to another store", async () => {
    oidcEnv();
    const token = await mint();
    const other = await callBaseline(withToken(token), `?tenantId=${T2}`);
    expect(other.status).toBe(403);
    expect(await other.json()).toEqual({ error: "tenant_mismatch" });
    expect(upstream).not.toHaveBeenCalled();
    expect((await callBaseline(withToken(token), `?tenantId=${T1}`)).status).toBe(200);
  });

  it("serves the read-only sample in preview", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", undefined);
    for (const name of [
      "CONVERT_API_URL",
      "CONVERT_CONFIG_APPLY_URL",
      "CONVERT_CONFIG_EXPORT_URL",
      "CONVERT_TENANT_ID",
    ])
      vi.stubEnv(name, undefined);
    const response = await callBaseline(sameOrigin);
    expect(await response.json()).toMatchObject({ source: "sample", applyEnabled: false, digest });
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("gateway mode on the offer check and the activity log", () => {
  const calls = routes.filter(([name]) => name === "trace-offer" || name === "config/audit");
  beforeEach(() => oidcEnv({ CONSOLE_OIDC_ENABLED: "false", CONVERT_TENANT_ID: T1 }));

  it.each(calls)(
    "%s refuses anonymous and cross-origin callers before upstream",
    async (_n, call) => {
      const anonymous = await call(sameOrigin);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toEqual({ error: "unauthorized" });
      for (const extra of [
        { origin: "https://evil.example.org" },
        { "sec-fetch-site": "cross-site" },
        { cookie: "session=1" },
      ]) {
        const foreign = await call(withToken("gateway-token", extra as Record<string, string>));
        expect(foreign.status).toBe(403);
        expect(await foreign.json()).toEqual({ error: "cross_origin" });
        expect(foreign.headers.get("cache-control")).toBe("private, no-store");
      }
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it.each(calls)(
    "%s forwards only the caller's bearer to the configured store",
    async (_n, call) => {
      const response = await call(withToken("gateway-token", { ...sameOrigin, cookie: "s=1" }));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const [input, init] = upstream.mock.calls[0]!;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      expect(new URL(String(input)).searchParams.get("tenantId") ?? body.tenantId).toBe(T1);
      expect(init).toMatchObject({ redirect: "error", cache: "no-store" });
      expect(sentHeaders(init).authorization).toBe("Bearer gateway-token");
      expect(Object.keys(sentHeaders(init))).not.toContain("cookie");
    },
  );

  it.each(calls)("%s answers 503 without a configured store", async (_n, call) => {
    vi.stubEnv("CONVERT_TENANT_ID", undefined);
    const response = await call(withToken("gateway-token"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "api_unconfigured" });
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe.each(["Console OIDC", "gateway"])("?tenantId= narrowing in %s mode", (mode) => {
  const calls: [string, (query: string, headers: Record<string, string>) => Promise<Response>][] = [
    ["baseline", (q, h) => baselineRoute(get("/api/config/baseline" + q, h))],
    ["plan", (q, h) => plan(post("/api/config/plan" + q, sample, h))],
    ["apply", (q, h) => apply(post("/api/config/apply" + q, applyBody, h))],
    ["audit", (q, h) => auditRoute(get("/api/config/audit" + q, h))],
    ["trace", (q, h) => traceOffer(post("/api/debug/trace-offer" + q, traceBody, h))],
  ];
  const setup = async () => {
    oidcEnv({ CONVERT_TENANT_ID: T1.toUpperCase() });
    if (mode === "Console OIDC") return withToken(await mint());
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    return withToken("gateway-user-credential", sameOrigin);
  };

  it.each(calls)("refuses %s for any other store before calling upstream", async (_name, call) => {
    const headers = await setup();
    for (const query of [`?tenantId=${T2}`, "?tenantId=", "?tenantId=another"]) {
      const response = await call(query, headers);
      expect(response.status, query).toBe(403);
      expect(await response.json(), query).toEqual({ error: "tenant_mismatch" });
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(calls)("allows %s for the active store in any letter case", async (_name, call) => {
    const headers = await setup();
    for (const query of ["", `?tenantId=${T1}`, `?tenantId=${T1.toUpperCase()}`])
      expect((await call(query, headers)).status, query).toBe(200);
  });

  if (mode === "gateway")
    it.each(calls)("refuses a pinned %s when no tenant is configured", async (_name, call) => {
      const headers = await setup();
      vi.stubEnv("CONVERT_TENANT_ID", undefined);
      const response = await call(`?tenantId=${T1}`, headers);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "tenant_mismatch" });
      expect(upstream).not.toHaveBeenCalled();
    });
});

describe("POST /api/analytics/sample-size", () => {
  describe("local preview mode", () => {
    beforeEach(() => {
      vi.stubEnv("CONSOLE_OIDC_ENABLED", undefined);
      vi.stubEnv("CONVERT_API_URL", undefined);
      vi.stubEnv("CONVERT_TENANT_ID", undefined);
    });

    it("computes locally with the WASM kernel and no upstream call", async () => {
      const response = await postSize({ baselineRate: 0.05, mdeRelative: 0.1, dailyTraffic: 1000 });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = await response.json();
      expect(body).toMatchObject({ source: "preview" });
      expect(Number.isSafeInteger(body.totalExposures)).toBe(true);
      expect(body.totalExposures).toBe(body.controlExposures + body.treatmentExposures);
      expect(body.estimatedDays).toBeGreaterThan(0);
      const absolute = await postSize({
        baselineRate: 0.05,
        mdeAbsolute: 0.01,
        alpha: 0.05,
        power: 0.9,
      });
      expect(absolute.status).toBe(200);
      expect(upstream).not.toHaveBeenCalled();
    });

    it.each<[string, unknown]>([
      ["non-object", [1]],
      ["null", null],
      ["missing baseline", { mdeRelative: 0.1 }],
      ["zero baseline", { baselineRate: 0, mdeRelative: 0.1 }],
      ["baseline one", { baselineRate: 1, mdeRelative: 0.1 }],
      ["string baseline", { baselineRate: "0.05", mdeRelative: 0.1 }],
      ["no mde", { baselineRate: 0.05 }],
      ["both mde", { baselineRate: 0.05, mdeRelative: 0.1, mdeAbsolute: 0.01 }],
      ["negative mde", { baselineRate: 0.05, mdeRelative: -0.1 }],
      ["zero absolute mde", { baselineRate: 0.05, mdeAbsolute: 0 }],
      ["absolute pushes rate past one", { baselineRate: 0.95, mdeAbsolute: 0.06 }],
      ["relative pushes rate past one", { baselineRate: 0.5, mdeRelative: 1 }],
      ["unknown key", { baselineRate: 0.05, mdeRelative: 0.1, extra: true }],
      ["tenant override", { baselineRate: 0.05, mdeRelative: 0.1, tenantId: T1 }],
      ["alpha out of range", { baselineRate: 0.05, mdeRelative: 0.1, alpha: 1 }],
      ["power out of range", { baselineRate: 0.05, mdeRelative: 0.1, power: 0.4 }],
      ["alpha not below power", { baselineRate: 0.05, mdeRelative: 0.1, alpha: 0.9, power: 0.6 }],
      ["zero weight", { baselineRate: 0.05, mdeRelative: 0.1, controlWeight: 0 }],
      ["fractional traffic", { baselineRate: 0.05, mdeRelative: 0.1, dailyTraffic: 1.5 }],
      ["negative traffic", { baselineRate: 0.05, mdeRelative: 0.1, dailyTraffic: -1 }],
      ["variants", { baselineRate: 0.05, mdeRelative: 0.1, variants: 3 }],
    ])("rejects %s with 400", async (_name, body) => {
      const response = await postSize(body);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    });

    it("rejects malformed JSON with 400", async () => {
      expect((await postSize("{nope")).status).toBe(400);
    });

    it("rejects bodies over 4096 bytes with 413", async () => {
      const response = await postSize({
        baselineRate: 0.05,
        mdeRelative: 0.1,
        pad: "x".repeat(5000),
      });
      expect(response.status).toBe(413);
    });

    it("rejects cross-origin requests with 403", async () => {
      for (const extra of [
        { origin: "https://evil.example.org" },
        { "sec-fetch-site": "cross-site" },
      ])
        expect((await postSize(sizeBody, extra)).status).toBe(403);
    });
  });

  describe("configured upstream (flag off)", () => {
    beforeEach(() => {
      vi.stubEnv("CONSOLE_OIDC_ENABLED", undefined);
      vi.stubEnv("CONVERT_API_URL", API);
      vi.stubEnv("CONVERT_TENANT_ID", T1);
    });
    const headers = { authorization: bearer("gateway-user-credential") };

    it("requires gateway authorization, same origin and a configured tenant", async () => {
      expect((await postSize(sizeBody)).status).toBe(401);
      expect(
        (await postSize(sizeBody, { ...headers, origin: "https://evil.example.org" })).status,
      ).toBe(403);
      vi.stubEnv("CONVERT_TENANT_ID", undefined);
      expect((await postSize(sizeBody, headers)).status).toBe(503);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("posts the validated input with the tenant, a timeout and no redirects", async () => {
      const response = await postSize({ ...sizeBody, alpha: 0.05 }, headers);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ source: "live", ...sizeResult });
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const [url, init] = upstream.mock.calls[0]!;
      expect(url).toBe(`${API}/v1/analytics/sample-size`);
      expect(init).toMatchObject({
        method: "POST",
        redirect: "error",
        headers: { authorization: headers.authorization },
      });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(init!.body as string)).toEqual({ tenantId: T1, ...sizeBody, alpha: 0.05 });
    });

    it("validates before calling upstream", async () => {
      expect((await postSize({ baselineRate: 2 }, headers)).status).toBe(400);
      expect((await postSize({ ...sizeBody, pad: "x".repeat(5000) }, headers)).status).toBe(413);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("maps upstream failures to bounded errors", async () => {
      for (const [status, expected] of [
        [400, 400],
        [401, 401],
        [403, 403],
        [404, 404],
        [429, 502],
        [500, 502],
      ] as const) {
        upstream.mockResolvedValueOnce(new Response("{}", { status }));
        expect((await postSize(sizeBody, headers)).status, String(status)).toBe(expected);
      }
      upstream.mockRejectedValueOnce(new TypeError("fetch failed"));
      expect((await postSize(sizeBody, headers)).status).toBe(502);
      for (const bad of [
        {},
        { controlExposures: 1, treatmentExposures: 1, totalExposures: "2" },
        { controlExposures: -1, treatmentExposures: 1, totalExposures: 0 },
        { controlExposures: 1.5, treatmentExposures: 1, totalExposures: 2.5 },
        { ...sizeResult, estimatedDays: Number.POSITIVE_INFINITY },
        { ...sizeResult, estimatedDays: "7" },
      ]) {
        upstream.mockResolvedValueOnce(
          new Response(JSON.stringify(bad), { headers: { "content-type": "application/json" } }),
        );
        expect((await postSize(sizeBody, headers)).status).toBe(502);
      }
      upstream.mockResolvedValueOnce(new Response("not json"));
      expect((await postSize(sizeBody, headers)).status).toBe(502);
    });

    it("drops unexpected upstream fields", async () => {
      upstream.mockResolvedValueOnce(
        Response.json({ ...sizeResult, estimatedDays: 4, secret: "x" }),
      );
      expect(await (await postSize(sizeBody, headers)).json()).toEqual({
        source: "live",
        ...sizeResult,
        estimatedDays: 4,
      });
    });
  });
});

describe("review fixes: ordering, audience, JWKS cooldown, unavailable view and cache headers", () => {
  const NO_STORE = "private, no-store";
  const oversize = "x".repeat(1024 * 1024 + 1);

  describe("config/plan authorizes before it reads the body", () => {
    beforeEach(() => oidcEnv());

    it.each([
      ["malformed JSON", "{nope"],
      ["an oversize body", oversize],
    ])("answers 401 for a missing token before %s", async (_name, body) => {
      const response = await plan(post("/api/config/plan", body));
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
      expect(upstream).not.toHaveBeenCalled();
    });

    it.each([
      ["malformed JSON", "{nope"],
      ["an oversize body", oversize],
    ])("answers 403 for an unbound store before %s", async (_name, body) => {
      const token = await mint({ store_id: "store-unbound" });
      const response = await plan(post("/api/config/plan", body, withToken(token)));
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("answers 403 for a cross-origin caller before parsing the body", async () => {
      const token = await mint();
      const response = await plan(
        post("/api/config/plan", "{nope", withToken(token, { origin: "https://evil.example.org" })),
      );
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
    });

    it.each([
      ["malformed JSON", "{nope"],
      ["an oversize body", oversize],
    ])("answers 503 when the JWKS is down before %s", async (_name, body) => {
      jwksMode = "error";
      const token = await mint();
      const response = await plan(post("/api/config/plan", body, withToken(token)));
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
    });

    it("answers 503 for a malformed flag before parsing the body", async () => {
      vi.stubEnv("CONSOLE_OIDC_ENABLED", "TRUE");
      for (const body of ["{nope", oversize]) {
        const response = await plan(post("/api/config/plan", body, withToken(await mint())));
        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe(NO_STORE);
      }
    });

    it("still reports 400 and 413 with no-store once the caller is authorized", async () => {
      const token = await mint();
      const bad = await plan(post("/api/config/plan", "{nope", withToken(token)));
      expect(bad.status).toBe(400);
      expect(bad.headers.get("cache-control")).toBe(NO_STORE);
      const big = await plan(post("/api/config/plan", oversize, withToken(token)));
      expect(big.status).toBe(413);
      expect(big.headers.get("cache-control")).toBe(NO_STORE);
    });

    it("keeps flag-off behavior: body errors come first and responses are no-store", async () => {
      vi.unstubAllEnvs();
      expect((await plan(post("/api/config/plan", "{nope", sameOrigin))).status).toBe(400);
      const ok = await plan(post("/api/config/plan", sample, sameOrigin));
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe(NO_STORE);
    });
  });

  describe("audience arrays", () => {
    beforeEach(() => oidcEnv());

    it.each([
      ["a number", 123],
      ["null", null],
      ["an empty string", ""],
      ["an object", {}],
    ])("rejects an audience array that also holds %s", async (_name, extra) => {
      await expectDenied(() => mint({ aud: [AUDIENCE, extra] }), 401);
    });

    it("accepts an all-string array containing the expected audience", async () => {
      const token = await mint({ aud: [AUDIENCE, "https://other.example.org/api"] });
      expect((await overview(get("/api/analytics/overview", withToken(token)))).status).toBe(200);
    });
  });

  describe("JWKS refresh cooldown counts every attempt", () => {
    beforeEach(() => oidcEnv());

    it("does not refetch inside the cooldown after a failed initial fetch", async () => {
      jwksMode = "error";
      const token = await mint();
      for (let i = 0; i < 4; i++)
        expect((await overview(get("/api/analytics/overview", withToken(token)))).status).toBe(503);
      expect(jwksHits).toBe(1);
    });

    it("does not refetch for repeated unknown kids after a failed refresh", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      expect((await overview(get("/api/analytics/overview", withToken(await mint())))).status).toBe(
        200,
      );
      expect(jwksHits).toBe(1);
      vi.setSystemTime(Date.now() + 31_000);
      jwksMode = "error";
      const first = await sign(claims(), { kid: "ghost-1" });
      expect((await overview(get("/api/analytics/overview", withToken(first)))).status).toBe(503);
      expect(jwksHits).toBe(2);
      const second = await sign(claims(), { kid: "ghost-2" });
      const status = (await overview(get("/api/analytics/overview", withToken(second)))).status;
      expect([401, 503]).toContain(status);
      expect(jwksHits).toBe(2);
      vi.setSystemTime(Date.now() + 31_000);
      jwksMode = "ok";
      const third = await sign(claims(), { kid: "ghost-3" });
      expect((await overview(get("/api/analytics/overview", withToken(third)))).status).toBe(401);
      expect(jwksHits).toBe(3);
    });
  });

  describe("unavailable baseline and loader errors", () => {
    beforeEach(() => oidcEnv());

    it("carries no profile or sample metadata", async () => {
      const baseline = await loadConfigBaseline(null);
      expect(baseline).toEqual({
        source: "unavailable",
        status: 401,
        error: "unauthorized",
        notice: expect.any(String),
        applyEnabled: false,
      });
      expect(JSON.stringify(baseline)).not.toContain(sample.host);
    });

    it("renders only the notice, with no preview copy or editor", async () => {
      const baseline = await loadConfigBaseline(null);
      const markup = renderToStaticMarkup(createElement(ConfigView, { baseline }));
      expect(markup).toContain("<h1>Configuration</h1>");
      expect(markup).toContain('role="status"');
      expect(markup).toContain("The live profile is unavailable for this session.");
      expect(markup).not.toContain("<textarea");
      expect(markup).not.toContain("<button");
      expect(markup).not.toContain("sample profile");
      expect(markup).not.toContain("Use references for secrets");
      expect(markup).not.toContain(sample.host);
    });

    it("preserves 401, 403 and 503 on loadReport and loadWorkspaceProfile", async () => {
      expect(await loadReport("analytics/overview", null)).toMatchObject({
        source: "error",
        status: 401,
        error: "unauthorized",
      });
      expect(await loadWorkspaceProfile(null)).toMatchObject({
        source: "error",
        status: 401,
        error: "unauthorized",
      });
      const unbound = bearer(await mint({ store_id: "store-unbound" }));
      expect(await loadReport("analytics/overview", unbound)).toMatchObject({
        source: "error",
        status: 403,
        error: "forbidden",
      });
      expect(await loadWorkspaceProfile(unbound)).toMatchObject({
        source: "error",
        status: 403,
        error: "forbidden",
      });
      resetConsoleOidcKeyCache();
      jwksMode = "error";
      const token = bearer(await mint());
      expect(await loadReport("analytics/overview", token)).toMatchObject({
        source: "error",
        status: 503,
        error: "console_oidc_unavailable",
      });
      expect(await loadWorkspaceProfile(token)).toMatchObject({
        source: "error",
        status: 503,
        error: "console_oidc_unavailable",
      });
    });

    it("distinguishes an upstream outage (502) from a denial", async () => {
      upstream.mockImplementation(async () => new Response("nope", { status: 500 }));
      const token = bearer(await mint());
      expect(await loadReport("analytics/overview", token)).toMatchObject({
        source: "error",
        status: 502,
        error: "api_unavailable",
      });
      expect(await loadWorkspaceProfile(token)).toMatchObject({
        source: "error",
        status: 502,
        error: "api_unavailable",
      });
    });
  });

  describe("sample-size body errors", () => {
    it("returns no-store 400 for malformed JSON", async () => {
      const response = await postSize("{nope");
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
    });

    it("returns no-store 413 that names the 4 KiB limit", async () => {
      const response = await postSize({ ...sizeBody, pad: "x".repeat(5000) });
      expect(response.status).toBe(413);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
      const { error } = (await response.json()) as { error: string };
      expect(error).toContain("4 KiB");
      expect(error).not.toContain("1 MiB");
    });

    it("keeps no-store on 400 and 413 for apply, promote-winner and trace-offer", async () => {
      oidcEnv();
      const headers = withToken(await mint());
      for (const [path, route] of [
        ["/api/config/apply", apply],
        ["/api/experiments/promote-winner", promote],
        ["/api/debug/trace-offer", traceOffer],
      ] as const) {
        const bad = await route(post(path, "{nope", headers));
        expect(bad.status, path).toBe(400);
        expect(bad.headers.get("cache-control"), path).toBe(NO_STORE);
        const big = await route(post(path, oversize, headers));
        expect(big.status, path).toBe(413);
        expect(big.headers.get("cache-control"), path).toBe(NO_STORE);
      }
    });
  });

  describe("security audit hardening: DNS-pinned JWKS, global-unicast privateHost, gateway dual-credentials, and body cancellation", () => {
    it("enforces global-unicast IPv4/IPv6 rules and blocks single-label / internal host suffixes in privateHost and isBlockedIpAddress", () => {
      for (const blockedHost of [
        "metadata",
        "redis",
        "db",
        "localhost",
        "api.localhost",
        "auth.internal",
        "service.local",
        "host.localdomain",
        "router.home.arpa",
        "xn--evil.example.com",
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.169.254",
        "172.16.0.1",
        "192.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "192.168.1.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "240.0.0.1",
        "[::]",
        "[::1]",
        "[::ffff:127.0.0.1]",
        "[::ffff:169.254.169.254]",
        "[100::1]",
        "[2001::1]",
        "[2001:db8::1]",
        "[2002::1]",
        "[3fff::1]",
        "[fc00::1]",
        "[fd00::1]",
        "[fe80::1]",
        "[ff02::1]",
      ]) {
        expect(privateHost(blockedHost), blockedHost).toBe(true);
      }

      expect(isBlockedIpAddress("2606:4700:4700::1111%eth0")).toBe(true);
      expect(isBlockedIpAddress("2606:4700:4700::1111")).toBe(false);
      expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
      expect(privateHost("api.convert.archwayai.com")).toBe(false);
      expect(privateHost("93.184.216.34")).toBe(false);
      expect(privateHost("[2606:4700:4700::1111]")).toBe(false);
    });

    it("enforces DNS-pinned HTTPS transport, SSRF blocking, and clean teardown in pinnedJwksFetch", async () => {
      const fakeErr = makeFakeJwksTransport();
      const target = "https://auth.example.org/.well-known/jwks.json";

      // Rejects non-HTTPS, explicit :443, dot-segments, mixed private DNS, and family mismatches
      await expect(
        pinnedJwksFetch(
          resolvePublicIpv4,
          fakeErr.transport,
        )("http://127.0.0.1:4000/.well-known/jwks.json"),
      ).rejects.toThrow();
      await expect(
        pinnedJwksFetch(
          resolvePublicIpv4,
          fakeErr.transport,
        )("https://auth.example.org:443/.well-known/jwks.json"),
      ).rejects.toThrow();
      await expect(
        pinnedJwksFetch(
          resolvePublicIpv4,
          fakeErr.transport,
        )("https://auth.example.org/../jwks.json"),
      ).rejects.toThrow();
      await expect(
        pinnedJwksFetch(resolveMixedPrivate, fakeErr.transport)(target),
      ).rejects.toThrow();
      await expect(
        pinnedJwksFetch(resolveMismatchedFamily, fakeErr.transport)(target),
      ).rejects.toThrow();
      expect(fakeErr.request.end).not.toHaveBeenCalled();

      // Pins lookup + TLS verification + SNI, and tears down redirects cleanly
      const fakeRedirect = makeFakeJwksTransport();
      const redirectPending = pinnedJwksFetch(resolvePublicIpv4, fakeRedirect.transport)(target);
      await vi.waitFor(() => expect(fakeRedirect.request.end).toHaveBeenCalled());
      expect(fakeRedirect.options).toMatchObject({
        agent: false,
        rejectUnauthorized: true,
        servername: "auth.example.org",
        port: 443,
      });
      const redirectRes = fakeRedirect.respond(302, {
        location: "https://evil.example/jwks.json",
      });
      expect((await redirectPending).status).toBe(302);
      expect(redirectRes.destroyed).toBe(true);
      expect(fakeRedirect.request.destroy).toHaveBeenCalled();

      // Rejects non-numeric and oversized content-length with 413 and destroys req & res
      for (const badLength of ["not-a-number", String(256 * 1024 + 1)]) {
        const fakeBad = makeFakeJwksTransport();
        const pending = pinnedJwksFetch(resolvePublicIpv4, fakeBad.transport)(target);
        await vi.waitFor(() => expect(fakeBad.request.end).toHaveBeenCalled());
        const upstreamRes = fakeBad.respond(200, { "content-length": badLength });
        expect((await pending).status, badLength).toBe(413);
        expect(upstreamRes.destroyed, badLength).toBe(true);
        expect(fakeBad.request.destroy, badLength).toHaveBeenCalled();
      }

      // Streams oversized body past 256 KiB cap through authorizeAdminToken -> 503 console_oidc_unavailable
      const oversizedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("x".repeat(256 * 1024 + 64)));
          controller.close();
        },
      });
      const env = {
        CONSOLE_OIDC_ENABLED: "true",
        CONSOLE_OIDC_ISSUER: "https://auth.example.org",
        CONSOLE_OIDC_AUDIENCE: AUDIENCE,
        CONSOLE_OIDC_CLIENT_ID: "archway-convert",
        CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(BINDINGS),
      };
      const tok = await mint({ iss: "https://auth.example.org" });
      const denied = await authorizeAdminToken(tok, {
        env,
        fetchJwks: async () => new Response(oversizedStream, { status: 200 }),
      });
      expect(denied).toEqual({ kind: "denied", status: 503, error: "console_oidc_unavailable" });
    });

    it("cancels request.body on oversized or non-numeric declared Content-Length in readJsonBodyWithLimit", async () => {
      for (const headerValue of ["9999999", "invalid"]) {
        const cancelled = vi.fn();
        const req = new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }), {
          headers: { "content-length": headerValue },
        });
        const result = await readJsonBodyWithLimit(req, 1024);
        expect(result.ok, headerValue).toBe(false);
        if (!result.ok) expect(result.response.status, headerValue).toBe(413);
        expect(cancelled, headerValue).toHaveBeenCalled();
      }
    });

    it("cancels upstream response.body on non-OK apply responses", async () => {
      vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
      vi.stubEnv("CONVERT_CONFIG_APPLY_URL", APPLY_URL);
      vi.stubEnv("CONVERT_TENANT_ID", T1);
      const cancelled = vi.fn();
      upstream.mockResolvedValueOnce(
        new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }), { status: 503 }),
      );
      const res = await apply(
        post(
          "/api/config/apply",
          { profile: sample, expectedVersion: 1, expectedDigest: digest },
          { authorization: "Bearer gateway-token" },
        ),
      );
      expect(res.status).toBe(502);
      expect(cancelled).toHaveBeenCalled();
    });

    it("rejects dual credentials in gateway mode (CONSOLE_OIDC_ENABLED=off) across all API routes and SSR loaders", async () => {
      vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
      vi.stubEnv("CONVERT_API_URL", API);
      vi.stubEnv("CONVERT_CONFIG_APPLY_URL", APPLY_URL);
      vi.stubEnv("CONVERT_TENANT_ID", T1);

      const gatewayToken = "gateway-user-token";
      const conflictingSets: readonly Record<string, string>[] = [
        { authorization: `Bearer ${gatewayToken}`, "x-archway-signature": "deadbeef" },
        { authorization: `Bearer ${gatewayToken}`, "x-shopify-hmac-sha256": "sig" },
        { authorization: `Bearer ${gatewayToken}`, "x-console-signature": "sig" },
        { authorization: `Bearer ${gatewayToken}`, "x-hub-signature": "sha1=deadbeef" },
        { authorization: `Bearer ${gatewayToken}`, "x-hub-signature-256": "sha256=deadbeef" },
        { authorization: `Bearer ${gatewayToken}, Bearer second-token` },
        { authorization: `Bearer ${gatewayToken} Bearer second-token` },
      ];

      for (const headers of conflictingSets) {
        const hdrs = new Headers(headers);
        expect(gatewayAuthorization(hdrs)).toBeNull();
        expect(rejectDualCredentials(hdrs)).toEqual({
          ok: false,
          status: 401,
          error: "dual_credentials_rejected",
        });

        for (const [name, call] of routes) {
          const res = await call(headers);
          expect(res.status, `${name} ${JSON.stringify(headers)}`).toBe(401);
          expect(await res.json(), name).toEqual({ error: "dual_credentials_rejected" });
          expect(res.headers.get("cache-control"), name).toBe(NO_STORE);
          expect(res.headers.get("vary"), name).toBe("Authorization");
          expect(res.headers.get("x-content-type-options"), name).toBe("nosniff");
          expect(res.headers.get("referrer-policy"), name).toBe("no-referrer");
        }

        // SSR loaders fail closed with 401 dual_credentials_rejected and zero preview fallback
        expect(await loadReport("analytics/overview", null, hdrs)).toEqual({
          source: "error",
          status: 401,
          error: "dual_credentials_rejected",
        });
        expect(await loadConfigBaseline(null, undefined, hdrs)).toMatchObject({
          source: "unavailable",
          status: 401,
          error: "dual_credentials_rejected",
        });
        for (const load of [loadWorkspaceProfile, loadConfigAudit])
          expect(await load(null, hdrs)).toEqual({
            source: "error",
            status: 401,
            error: "dual_credentials_rejected",
          });
      }

      // Record-header duplicate Authorization forms rejected directly too
      expect(rejectDualCredentials({ authorization: ["Bearer a", "Bearer b"] })).toEqual({
        ok: false,
        status: 401,
        error: "dual_credentials_rejected",
      });
      expect(
        rejectDualCredentials({ authorization: "Bearer a", Authorization: "Bearer b" }),
      ).toEqual({
        ok: false,
        status: 401,
        error: "dual_credentials_rejected",
      });

      expect(upstream).not.toHaveBeenCalled();
    });

    it("refuses non-JSON bodies with 415 on every POST route in gateway mode", async () => {
      vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
      vi.stubEnv("CONVERT_API_URL", API);
      vi.stubEnv("CONVERT_CONFIG_APPLY_URL", APPLY_URL);
      vi.stubEnv("CONVERT_TENANT_ID", T1);
      const posts = routes.filter(
        ([name]) =>
          !["overview", "surveys/summary", "config/baseline", "config/audit"].includes(name),
      );
      expect(posts).toHaveLength(5);
      for (const type of [
        "text/plain",
        "application/x-www-form-urlencoded",
        "multipart/form-data; boundary=x",
      ])
        for (const [name, call] of posts) {
          const res = await call({ authorization: "Bearer gateway-token", "content-type": type });
          expect(res.status, `${name} ${type}`).toBe(415);
          expect(res.headers.get("cache-control"), name).toBe(NO_STORE);
        }
      expect(upstream).not.toHaveBeenCalled();
    });

    it("enforces strict canonical HTTPS URLs and static admin env-key parity (ignoring empty values) in validateConsoleOidcConfig", () => {
      const base = {
        CONSOLE_OIDC_ISSUER: "https://auth.example.org",
        CONSOLE_OIDC_AUDIENCE: AUDIENCE,
        CONSOLE_OIDC_CLIENT_ID: "archway-convert",
        CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(BINDINGS),
      };

      // Empty/whitespace static admin vars do not block OIDC
      expect(
        validateConsoleOidcConfig({
          ...base,
          CONVERT_ADMIN_TOKEN: "",
          CONVERT_ADMIN_ACTOR: "   ",
          CONVERT_ADMIN_TENANT_IDS: "",
          CONVERT_ADMIN_TOKENS_JSON: "  ",
        }).ok,
      ).toBe(true);

      // Any non-empty static admin env key blocks OIDC startup
      for (const staticKey of [
        "CONVERT_ADMIN_TOKEN",
        "CONVERT_ADMIN_ACTOR",
        "CONVERT_ADMIN_TENANT_IDS",
        "CONVERT_ADMIN_TOKENS_JSON",
      ]) {
        expect(
          validateConsoleOidcConfig({ ...base, [staticKey]: "configured" }).ok,
          staticKey,
        ).toBe(false);
      }

      // Strict canonical HTTPS URL rules reject :443, dot-segments, single-label, internal suffixes
      for (const badIssuer of [
        "https://auth.example.org:443",
        "https://metadata",
        "https://auth.internal",
        "https://auth.local",
        "https://auth.localdomain",
        "https://router.home.arpa",
      ]) {
        expect(
          validateConsoleOidcConfig({ ...base, CONSOLE_OIDC_ISSUER: badIssuer }).ok,
          badIssuer,
        ).toBe(false);
      }
      for (const badJwks of [
        "https://auth.example.org/../jwks.json",
        "https://auth.example.org/./jwks.json",
        "https://auth.example.org//jwks.json",
      ]) {
        expect(
          validateConsoleOidcConfig({ ...base, CONSOLE_OIDC_JWKS_URL: badJwks }).ok,
          badJwks,
        ).toBe(false);
      }
    });
  });
});
