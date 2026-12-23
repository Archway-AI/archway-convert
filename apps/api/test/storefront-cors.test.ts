import type { ProfileSurvey } from "@archwayai/convert-config";
import { Secret } from "@archwayai/convert-host";
import { createInMemoryHostPort } from "@archwayai/convert-host/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, type ApiDeps } from "../src/app.ts";
import { createInMemorySubmissionLedger } from "../src/index.ts";
import {
  createSignedStorefrontSessionResolver,
  signStorefrontSessionToken,
  STOREFRONT_TOKEN_HEADER,
} from "../src/storefront-auth.ts";
import {
  adminSessions,
  createHarness,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  type Harness,
} from "./support/harness.ts";

const ORIGIN = "https://merchant-store.example";
const SESSION_SECRET = new Secret("storefront-cors-session-secret-0123456789");
const resolver = createSignedStorefrontSessionResolver({ secret: SESSION_SECRET });
const PREFLIGHT = {
  origin: ORIGIN,
  "access-control-request-method": "POST",
  "access-control-request-headers": "content-type, x-tenant-id, x-archway-storefront-token",
};

// Preflight and auth-failure paths never reach Postgres, so an unreachable pool keeps them hermetic.
const deadPool = new pg.Pool({
  connectionString: "postgres://nobody@127.0.0.1:1/none",
  connectionTimeoutMillis: 200,
});
afterAll(async () => {
  await deadPool.end();
});

const app = (extra: Partial<ApiDeps> = {}) =>
  createApp({
    pool: deadPool,
    hostPort: createInMemoryHostPort(),
    providerSecret: PROVIDER_SECRET,
    subjectHashKey: SUBJECT_KEY,
    resolveAdminSession: adminSessions,
    resolveStorefrontSession: resolver,
    rateLimits: false,
    ...extra,
  });

const preflight = (a: ReturnType<typeof app>, path: string) =>
  a.request(path, { method: "OPTIONS", headers: PREFLIGHT });

const post = (
  a: { request: ReturnType<typeof app>["request"] },
  path: string,
  headers: Record<string, string> = {},
  body = "{}",
) =>
  a.request(path, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body,
  });

function expectCors(res: Response, methods = "POST, OPTIONS"): void {
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(res.headers.get("access-control-allow-methods")).toBe(methods);
  expect(res.headers.has("access-control-allow-credentials")).toBe(false);
}

function expectPreflight(res: Response, methods = "POST, OPTIONS"): void {
  expect(res.status).toBe(204);
  expectCors(res, methods);
  const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
  for (const header of [
    "x-archway-storefront-token",
    "x-tenant-id",
    "content-type",
    "authorization",
  ]) {
    expect(allowed).toContain(header);
  }
  expect(res.headers.get("access-control-max-age")).toBe("600");
  expect(res.headers.get("cache-control")).toContain("no-store");
}

function expectNoCors(res: Response): void {
  expect(res.headers.get("access-control-allow-origin")).not.toBe("*");
  expect(res.headers.has("access-control-allow-methods")).toBe(false);
}

const survey = {
  key: "how_heard",
  slot: "thank_you_after_details",
  prompt: "How did you hear about us?",
  questionType: "single_choice",
  options: [{ key: "friend", label: "A friend" }],
  enabled: true,
} as unknown as ProfileSurvey;

const hostedSurveyDeps = {
  signingKey: "k".repeat(40),
  loadSurvey: async () => survey,
  ...createInMemorySubmissionLedger(() => Date.now()),
  storeAnswer: () => undefined,
};
const quizDeps = { resolveQuiz: () => null, resolveRuleset: () => null };

describe("storefront CORS on promo and offer routes", () => {
  const a = app();

  for (const path of ["/v1/promos", "/v1/promos/leads", "/v1/promos/impression", "/v1/offers"]) {
    it(`answers OPTIONS ${path} with a credential-free 204 preflight`, async () => {
      expectPreflight(await preflight(a, path));
    });

    it(`returns the unauthenticated POST ${path} 401 with CORS`, async () => {
      const res = await post(a, path);
      expect(res.status).toBe(401);
      expectCors(res);
      expect(res.headers.get("cache-control")).toContain("no-store");
    });
  }

  it("keeps CORS on 413 and 500 responses", async () => {
    const big = await post(a, "/v1/promos", {}, JSON.stringify({ pad: "x".repeat(2_000_000) }));
    expect(big.status).toBe(413);
    expectCors(big);

    const throwing = app({
      resolveStorefrontSession: () => {
        throw new Error("boom");
      },
    });
    const failed = await post(throwing, "/v1/offers", { authorization: "Bearer x" });
    expect(failed.status).toBe(500);
    expectCors(failed);
  });

  it("keeps CORS on pre-auth 429 responses", async () => {
    const limited = app({
      rateLimits: { promos: { capacity: 1, refillPerSecond: 0.000_001 } },
    });
    let res: Response | undefined;
    for (let i = 0; i < 50; i += 1) {
      res = await post(limited, "/v1/promos");
      if (res.status === 429) break;
    }
    expect(res?.status).toBe(429);
    expectCors(res!);
  });

  it("does not add wildcard CORS to admin, webhook or unrelated routes", async () => {
    for (const path of [
      "/v1/config/draft",
      "/v1/admin/tenants",
      "/v1/analytics/summary",
      "/v1/experiments/x",
      "/v1/debug/trace-offer",
      "/v1/mcp/rpc",
      "/v1/webhooks/shopify",
    ]) {
      const res = await preflight(a, path);
      expect(res.status, path).not.toBe(204);
      expectNoCors(res);
    }
  });
});

describe("storefront CORS on optional quiz and hosted survey mounts", () => {
  it("covers /v1/quizzes/* only when quizDeps is configured", async () => {
    const configured = await preflight(app({ quizDeps }), "/v1/quizzes/demo/start");
    expectPreflight(configured, "GET, POST, OPTIONS");
    const unauthorized = await post(app({ quizDeps }), "/v1/quizzes/demo/evaluate");
    expect(unauthorized.status).toBe(401);
    expectCors(unauthorized, "GET, POST, OPTIONS");

    const unconfigured = await preflight(app(), "/v1/quizzes/demo/start");
    expect(unconfigured.status).toBe(404);
    expectNoCors(unconfigured);
  });

  it("covers /v1/surveys/hosted/* only when hostedSurveyDeps is configured", async () => {
    const configured = await preflight(app({ hostedSurveyDeps }), "/v1/surveys/hosted/submit");
    expectPreflight(configured, "GET, POST, OPTIONS");
    const badToken = await app({ hostedSurveyDeps }).request(
      "/v1/surveys/hosted/how_heard?token=x",
      {
        headers: { origin: ORIGIN },
      },
    );
    expect(badToken.status).toBeGreaterThanOrEqual(400);
    expectCors(badToken, "GET, POST, OPTIONS");

    const unconfigured = await preflight(app(), "/v1/surveys/hosted/submit");
    expect(unconfigured.status).toBe(404);
    expectNoCors(unconfigured);
  });
});

describe("storefront CORS on authenticated responses", () => {
  let h: Harness;
  let tenant: string;

  beforeAll(async () => {
    h = await createHarness({ resolveStorefrontSession: resolver });
    tenant = await h.provisionTenant("97101", true);
  });

  afterAll(async () => {
    await h.db.drop();
  });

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

  for (const [path, body] of [
    ["/v1/promos", {}],
    ["/v1/offers", offersBody],
  ] as const) {
    it(`returns an authenticated POST ${path} 200 with CORS`, async () => {
      const token = signStorefrontSessionToken(SESSION_SECRET, { tenantId: tenant });
      const res = await post(
        h.app,
        path,
        { [STOREFRONT_TOKEN_HEADER]: token, "x-tenant-id": tenant },
        JSON.stringify(body),
      );
      expect(res.status).toBe(200);
      expectCors(res);
    });
  }
});
