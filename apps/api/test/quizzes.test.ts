import type { CatalogVariant, ConvertHostPort } from "@archwayai/convert-host";
import type { Ruleset } from "@archwayai/convert-rules-engine";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  quizzesRoutes,
  type QuizCompletionEvent,
  type QuizRouteDeps,
} from "../src/routes/quizzes.ts";

const TENANT = "0b6f9a8e-3c1d-4e5f-8a9b-1c2d3e4f5a6b";
const NO_STORE = "private, no-store";

const quiz = {
  key: "skin-routine",
  title: "Find your routine",
  steps: [
    {
      key: "skin-type",
      type: "single_choice",
      prompt: "What is your skin type?",
      options: [
        { key: "oily", label: "Oily", tags: ["skin:oily"], nextStepKey: "shine" },
        { key: "dry", label: "Dry", tags: ["skin:dry"], nextStepKey: "flaking" },
      ],
    },
    {
      key: "shine",
      type: "single_choice",
      prompt: "How shiny by midday?",
      nextStepKey: "goals",
      options: [
        { key: "very", label: "Very", metafieldSignals: { finish: "matte" } },
        { key: "little", label: "A little" },
      ],
    },
    {
      key: "flaking",
      type: "single_choice",
      prompt: "Do you see flaking?",
      nextStepKey: "goals",
      options: [
        { key: "yes", label: "Yes" },
        { key: "no", label: "No" },
      ],
    },
    {
      key: "goals",
      type: "multi_response",
      prompt: "Pick your goals",
      options: [
        { key: "acne", label: "Clear breakouts", tags: ["goal:acne"] },
        { key: "glow", label: "Glow", tags: ["goal:glow"] },
      ],
    },
  ],
  leadGate: {
    channels: ["email"],
    consentRequired: true,
    consentText: "Email me my routine and offers.",
  },
  incentive: { couponCode: "QUIZ10", label: "10% off" },
  rulesetKey: "routine",
  maxRecommendations: 3,
  bundleKey: "routine-bundle",
};

const ruleset: Ruleset = {
  id: "routine",
  name: "Routine",
  version: 1,
  enabled: true,
  rules: [
    {
      id: "oily-acne",
      priority: 1,
      match: "all",
      conditions: [
        { type: "customer_tag", operator: "all", tags: ["skin:oily", "goal:acne"] },
        { type: "cart_attribute", key: "quiz.finish", operator: "equals", value: "matte" },
      ],
      action: {
        type: "static_variants",
        variantIds: ["cleanser-bha", "gel-matte", "spf-matte", "toner"],
      },
    },
  ],
  fallbackAction: { type: "static_variants", variantIds: ["starter-kit"] },
};

const variant = (variantId: string, available = true): CatalogVariant => ({
  variantId,
  productId: `p-${variantId}`,
  title: variantId,
  priceCents: 1000,
  currencyCode: "USD",
  available,
});

const context = { cart: { currencyCode: "USD", subtotalCents: 0, lines: [] } };
const consentText = quiz.leadGate.consentText;
const fullAnswers = { "skin-type": ["oily"], shine: ["very"], goals: ["acne"] };

type Overrides = { [K in keyof QuizRouteDeps]?: QuizRouteDeps[K] | undefined };

function harness(overrides: Overrides = {}, stored: unknown = quiz) {
  const resolveCatalogVariants = vi.fn(async ({ variantIds }: { variantIds: readonly string[] }) =>
    variantIds.flatMap((id) =>
      id === "gel-matte" ? [variant(id, false)] : id === "toner" ? [] : [variant(id)],
    ),
  );
  const events: QuizCompletionEvent[] = [];
  const onQuizCompleted = vi.fn((event: QuizCompletionEvent) => {
    events.push(event);
  });
  const deps: QuizRouteDeps = {
    resolveStorefrontSession: (req) =>
      req.headers.get("authorization") === "Bearer ok" ? { tenantId: TENANT } : null,
    hostPort: { resolveCatalogVariants } as unknown as ConvertHostPort,
    resolveQuiz: (tenantId, key) => (tenantId === TENANT && key === "skin-routine" ? stored : null),
    resolveRuleset: (_tenantId, key) => (key === "routine" ? ruleset : null),
    onQuizCompleted,
    now: () => new Date("2026-12-23T00:00:00Z"),
    ...(overrides as Partial<QuizRouteDeps>),
  };
  const app = new Hono().route("/v1/quizzes", quizzesRoutes(deps));
  const post = (body: unknown, headers: Record<string, string> = {}, key = "skin-routine") =>
    app.request(`/v1/quizzes/${key}/evaluate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ok", ...headers },
      body: JSON.stringify(body),
    });
  return { app, post, resolveCatalogVariants, onQuizCompleted, events };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("POST /v1/quizzes/:quizKey/evaluate", () => {
  it("authenticates the tenant and refuses a mismatched tenant header", async () => {
    const { post } = harness();
    const anonymous = await post({ answers: {}, context }, { authorization: "Bearer nope" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("cache-control")).toBe(NO_STORE);
    const spoofed = await post(
      { answers: {}, context },
      { "x-tenant-id": "11111111-1111-4111-8111-111111111111" },
    );
    expect(spoofed.status).toBe(403);
    expect((await post({ answers: {}, context }, {}, "other")).status).toBe(404);
    const noResolver = harness({ resolveStorefrontSession: undefined });
    expect((await noResolver.post({ answers: {}, context })).status).toBe(401);
  });

  it("fails closed on a stored quiz with a cycle", async () => {
    const cyclic = {
      ...quiz,
      steps: quiz.steps.map((s) => (s.key === "goals" ? { ...s, nextStepKey: "skin-type" } : s)),
    };
    const { post } = harness({}, cyclic);
    const response = await post({ answers: {}, context });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "quiz_invalid" });
  });

  it("returns the next branched step without reading the catalog", async () => {
    const { post, resolveCatalogVariants } = harness();
    const response = await post({ answers: { "skin-type": ["dry"] }, context });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "in_progress",
      path: ["skin-type"],
      progressPercent: 33,
      nextStep: { key: "flaking", prompt: "Do you see flaking?" },
    });
    // Merchandising tags and signals never leave the server.
    expect(JSON.stringify(body)).not.toContain("metafieldSignals");
    expect(resolveCatalogVariants).not.toHaveBeenCalled();
  });

  it("rejects off-path answers and malformed bodies", async () => {
    const { post } = harness();
    const offPath = await post({ answers: { "skin-type": ["oily"], flaking: ["yes"] }, context });
    expect(offPath.status).toBe(400);
    expect(await offPath.json()).toEqual({ error: "off_path_answer", stepKey: "flaking" });
    expect((await post({ answers: { "skin-type": "oily" }, context })).status).toBe(400);
    expect((await post({ answers: {}, context, extra: true })).status).toBe(400);
  });

  it("requires the lead gate before results and rejects unconsented leads", async () => {
    const { post, onQuizCompleted, resolveCatalogVariants } = harness();
    const gated = await post({ answers: fullAnswers, context });
    expect(await gated.json()).toMatchObject({
      status: "lead_required",
      leadGate: { channels: ["email"], consentText },
    });
    const notAllowedSkip = await post({ answers: fullAnswers, context, skipLead: true });
    expect(await notAllowedSkip.json()).toMatchObject({ status: "lead_required" });
    const unconsented = await post({
      answers: fullAnswers,
      context,
      lead: { email: "a@b.co", consent: false, consentText },
    });
    expect(unconsented.status).toBe(422);
    const wrongCopy = await post({
      answers: fullAnswers,
      context,
      lead: { email: "a@b.co", consent: true, consentText: "something else" },
    });
    expect(wrongCopy.status).toBe(422);
    await flush();
    expect(onQuizCompleted).not.toHaveBeenCalled();
    expect(resolveCatalogVariants).not.toHaveBeenCalled();
  });

  it("hydrates availability from the host, ignores shopper catalog data, and unlocks the incentive", async () => {
    const { post, resolveCatalogVariants, events } = harness();
    const shopperCatalog = [
      {
        productId: "p",
        variantId: "gel-matte",
        priceCents: 1,
        collectionIds: [],
        available: true,
      },
    ];
    const response = await post({
      answers: fullAnswers,
      context: { ...context, catalog: shopperCatalog },
      lead: { email: "shopper@example.com", consent: true, consentText },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
    const body = (await response.json()) as {
      recommendations: { variantId: string }[];
    } & Record<string, unknown>;
    expect(resolveCatalogVariants).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        variantIds: expect.arrayContaining(["cleanser-bha", "gel-matte", "spf-matte", "toner"]),
      }),
    );
    // gel-matte is unavailable per the host (the shopper's claim is ignored); toner is unlisted, so fails closed.
    expect(body.recommendations.map((r) => r.variantId)).toEqual(["cleanser-bha", "spf-matte"]);
    expect(body).toMatchObject({
      status: "complete",
      matchedRuleIds: ["oily-acne"],
      bundleKey: "routine-bundle",
      incentive: { couponCode: "QUIZ10", label: "10% off" },
      zeroPartyProfile: fullAnswers,
    });
    await flush();
    expect(events).toEqual([
      {
        tenantId: TENANT,
        quizKey: "skin-routine",
        completedAt: "2026-12-23T00:00:00.000Z",
        zeroPartyProfile: fullAnswers,
        derivedTags: expect.arrayContaining(["skin:oily", "goal:acne", "quiz:shine:very"]),
        recommendedVariantIds: ["cleanser-bha", "spf-matte"],
        leadSkipped: false,
        lead: { email: "shopper@example.com", consentText },
      },
    ]);
  });

  it("serves results without the incentive when an optional gate is skipped", async () => {
    const skippable = { ...quiz, leadGate: { ...quiz.leadGate, allowSkip: true } };
    const { post, events } = harness({}, skippable);
    const response = await post({ answers: fullAnswers, context, skipLead: true });
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "complete" });
    expect(body).not.toHaveProperty("incentive");
    await flush();
    expect(events[0]).toMatchObject({ leadSkipped: true });
    expect(events[0]).not.toHaveProperty("lead");
  });

  it("keeps answering when the completion sink throws, and fails closed when the host is down", async () => {
    const { post } = harness({
      onQuizCompleted: () => {
        throw new Error("sink down");
      },
      hostPort: {
        resolveCatalogVariants: async () => {
          throw new Error("host down");
        },
      } as unknown as ConvertHostPort,
    });
    const response = await post({
      answers: fullAnswers,
      context,
      lead: { email: "shopper@example.com", consent: true, consentText },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "complete", recommendations: [] });
  });
});

describe("GET /v1/quizzes/:quizKey", () => {
  it("serves the storefront-safe definition", async () => {
    const { app } = harness();
    const response = await app.request("/v1/quizzes/skin-routine", {
      headers: { authorization: "Bearer ok" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
    const text = await response.text();
    expect(text).not.toContain("tags");
    expect(text).not.toContain("QUIZ10");
    expect(text).not.toContain("rulesetKey");
    expect(JSON.parse(text)).toMatchObject({ key: "skin-routine", bundleKey: "routine-bundle" });
  });
});
