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
});
