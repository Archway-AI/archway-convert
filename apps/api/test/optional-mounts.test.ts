import type { ProfileSurvey } from "@archwayai/convert-config";
import { createInMemoryHostPort } from "@archwayai/convert-host/testing";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createApp, type ApiDeps } from "../src/app.ts";
import {
  createInMemorySubmissionLedger,
  hostedSurveyRoutes,
  mintHostedSurveyToken,
  quizzesRoutes,
} from "../src/index.ts";
import { adminSessions, PROVIDER_SECRET, SUBJECT_KEY } from "./support/harness.ts";

const TENANT = "0b6f9a8e-3c1d-4e5f-8a9b-1c2d3e4f5a6b";
const KEY = "k".repeat(40);
const NOW = Date.parse("2026-06-01T00:00:00Z");

const survey = {
  key: "how_heard",
  slot: "thank_you_after_details",
  prompt: "How did you hear about us?",
  questionType: "single_choice",
  options: [{ key: "friend", label: "A friend" }],
  enabled: true,
} as unknown as ProfileSurvey;

// These routes never touch Postgres, so an unreachable pool keeps the test hermetic.
const pool = new pg.Pool({
  connectionString: "postgres://nobody@127.0.0.1:1/none",
  connectionTimeoutMillis: 200,
});
afterAll(async () => {
  await pool.end();
});

const base = (extra: Partial<ApiDeps> = {}) =>
  createApp({
    pool,
    hostPort: createInMemoryHostPort(),
    providerSecret: PROVIDER_SECRET,
    subjectHashKey: SUBJECT_KEY,
    resolveAdminSession: adminSessions,
    ...extra,
  });

describe("optional hosted survey and quiz mounts", () => {
  it("exports the route factories from the package entry", () => {
    expect(typeof hostedSurveyRoutes).toBe("function");
    expect(typeof quizzesRoutes).toBe("function");
  });

  it("does not mount either route group by default", async () => {
    const app = base();
    expect((await app.request("/v1/surveys/hosted/how_heard?token=x")).status).toBe(404);
    const quiz = await app.request("/v1/quizzes/skin/evaluate", { method: "POST", body: "{}" });
    expect(quiz.status).toBe(404);
  });

  it("mounts hosted surveys under /v1/surveys/hosted when hostedSurveyDeps is set", async () => {
    const app = base({
      hostedSurveyDeps: {
        signingKey: KEY,
        loadSurvey: async (tenantId, key) =>
          tenantId === "t1" && key === "how_heard" ? survey : undefined,
        ...createInMemorySubmissionLedger(() => NOW),
        storeAnswer: () => undefined,
        now: () => NOW,
      },
    });
    const token = mintHostedSurveyToken(KEY, {
      tenantId: "t1",
      surveyKey: "how_heard",
      channel: "hosted_link",
      jti: "j1",
      exp: NOW / 1000 + 600,
    });
    const res = await app.request(`/v1/surveys/hosted/how_heard?token=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("mounts quizzes under /v1/quizzes with the app's storefront session auth", async () => {
    const app = base({
      resolveStorefrontSession: (req) =>
        req.headers.get("authorization") === "Bearer ok" ? { tenantId: TENANT } : null,
      quizDeps: { resolveQuiz: () => null, resolveRuleset: () => null },
    });
    const unauthorized = await app.request("/v1/quizzes/skin/evaluate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("cache-control")).toBe("private, no-store");
    const missing = await app.request("/v1/quizzes/skin", {
      headers: { authorization: "Bearer ok" },
    });
    expect(missing.status).toBe(404);
  });

  it("enforces the configured per-tenant quiz bucket on mounted GET and POST quiz routes", async () => {
    const app = base({
      resolveStorefrontSession: (req) =>
        req.headers.get("authorization") === "Bearer ok" ? { tenantId: TENANT } : null,
      quizDeps: { resolveQuiz: () => null, resolveRuleset: () => null },
      rateLimits: { quizzes: { capacity: 2, refillPerSecond: 0.001 } },
    });
    const auth = { authorization: "Bearer ok", "content-type": "application/json" };
    const first = await app.request("/v1/quizzes/skin", { headers: auth });
    const second = await app.request("/v1/quizzes/skin/evaluate", {
      method: "POST",
      headers: auth,
      body: "{}",
    });
    for (const [res, remaining] of [
      [first, "1"],
      [second, "0"],
    ] as const) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "quiz_not_found" });
      expect(res.headers.get("x-ratelimit-limit")).toBe("2");
      expect(res.headers.get("x-ratelimit-remaining")).toBe(remaining);
    }
    const third = await app.request("/v1/quizzes/skin", { headers: auth });
    expect(third.status).toBe(429);
    expect(await third.json()).toEqual({ error: "rate_limited" });
    expect(third.headers.get("retry-after")).not.toBeNull();
    expect(third.headers.get("x-ratelimit-limit")).toBe("2");
    expect(third.headers.get("access-control-allow-origin")).toBe("*");
    expect(third.headers.get("cache-control")).toBe("private, no-store");
  });

  it("sheds unauthenticated quiz floods with the pre-auth IP bucket before auth", async () => {
    const app = base({
      resolveStorefrontSession: () => null,
      quizDeps: { resolveQuiz: () => null, resolveRuleset: () => null },
      rateLimits: { quizzes: { capacity: 1, refillPerSecond: 0.001 } },
    });
    // Pre-auth budget is 10x the per-tenant bucket.
    for (let i = 0; i < 10; i++) {
      expect((await app.request("/v1/quizzes/skin")).status).toBe(401);
    }
    const shed = await app.request("/v1/quizzes/skin/evaluate", { method: "POST", body: "{}" });
    expect(shed.status).toBe(429);
    expect(shed.headers.get("access-control-allow-origin")).toBe("*");
    expect(shed.headers.get("cache-control")).toBe("private, no-store");
  });

  it("keeps unconfigured quiz paths a plain 404, never 429, under a tight quiz bucket", async () => {
    const app = base({ rateLimits: { quizzes: { capacity: 1, refillPerSecond: 0.001 } } });
    for (let i = 0; i < 15; i++) {
      const res = await app.request("/v1/quizzes/skin/evaluate", { method: "POST", body: "{}" });
      expect(res.status).toBe(404);
      expect(res.headers.get("x-ratelimit-limit")).toBeNull();
    }
  });
});
