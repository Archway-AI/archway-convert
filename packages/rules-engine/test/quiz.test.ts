import { describe, expect, it } from "vitest";
import {
  evaluateQuizSession,
  GuidedQuizSchema,
  hasQuizCycle,
  isQuizLeadSatisfied,
  QuizValidationError,
  type GuidedQuiz,
} from "../src/quiz.ts";
import type { EvaluationContext, Ruleset } from "../src/types.ts";

const skinQuiz = {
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
        { key: "yes", label: "Yes", metafieldSignals: { finish: "dewy" } },
        { key: "no", label: "No" },
      ],
    },
    {
      key: "goals",
      type: "multi_response",
      prompt: "Pick your goals",
      maxSelections: 2,
      options: [
        { key: "acne", label: "Clear breakouts", tags: ["goal:acne"] },
        { key: "aging", label: "Fine lines", tags: ["goal:aging"] },
        { key: "glow", label: "Glow", tags: ["goal:glow"] },
      ],
    },
  ],
  leadGate: {
    channels: ["email", "sms"],
    consentRequired: true,
    consentText: "Email me my routine and offers.",
  },
  incentive: { couponCode: "QUIZ10", label: "10% off your routine" },
  rulesetKey: "routine",
  maxRecommendations: 3,
  bundleKey: "routine-bundle",
};

const quiz: GuidedQuiz = GuidedQuizSchema.parse(skinQuiz);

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
      action: { type: "static_variants", variantIds: ["cleanser-bha", "gel-matte", "spf-matte"] },
    },
    {
      id: "dry",
      priority: 2,
      match: "all",
      conditions: [{ type: "customer_tag", operator: "any", tags: ["skin:dry"] }],
      action: { type: "static_variants", variantIds: ["balm", "cream-rich", "serum-ha", "spf"] },
    },
  ],
  fallbackAction: { type: "static_variants", variantIds: ["starter-kit"] },
};

const base: EvaluationContext = {
  cart: { currencyCode: "USD", subtotalCents: 0, lines: [] },
  customer: { tags: ["vip"] },
};

const withSteps = (steps: unknown[]) => ({ ...skinQuiz, steps });
const option = (key: string, nextStepKey?: string) => ({
  key,
  label: key,
  ...(nextStepKey ? { nextStepKey } : {}),
});
const step = (key: string, next?: string, branches: (string | undefined)[] = []) => ({
  key,
  type: "single_choice",
  prompt: key,
  ...(next ? { nextStepKey: next } : {}),
  options: [option(`${key}-a`, branches[0]), option(`${key}-b`, branches[1])],
});

describe("GuidedQuizSchema", () => {
  it("accepts a valid branching quiz", () => {
    expect(GuidedQuizSchema.safeParse(skinQuiz).success).toBe(true);
    expect(quiz.steps).toHaveLength(4);
  });

  it("rejects a cyclic step graph fail-closed", () => {
    const cyclic = withSteps([step("a", "b"), step("b", "c"), step("c", undefined, ["a"])]);
    const result = GuidedQuizSchema.safeParse(cyclic);
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.map((i) => i.message)).toContain("step graph has a cycle");
    expect(() => GuidedQuizSchema.parse(cyclic)).toThrow(QuizValidationError);
  });

  it("rejects a self-loop through an option branch", () => {
    expect(
      GuidedQuizSchema.safeParse(withSteps([step("a", "b", ["a"]), step("b", "c"), step("c")]))
        .success,
    ).toBe(false);
  });

  it("rejects dangling nextStepKey edges and unreachable steps", () => {
    const dangling = GuidedQuizSchema.safeParse(
      withSteps([step("a", "b"), step("b", "ghost"), step("c")]),
    );
    expect(dangling.success).toBe(false);
    if (!dangling.success) {
      const messages = dangling.error.issues.map((i) => i.message);
      expect(messages).toContain('unknown step "ghost"');
      expect(messages).toContain('step "c" is unreachable');
    }
  });

  it("rejects bad step counts, unknown keys, bad lead gates and bad limits", () => {
    expect(GuidedQuizSchema.safeParse(withSteps([step("a", "b"), step("b")])).success).toBe(false);
    const nine = Array.from({ length: 9 }, (_, i) =>
      step(`s${i}`, i < 8 ? `s${i + 1}` : undefined),
    );
    expect(GuidedQuizSchema.safeParse(withSteps(nine)).success).toBe(false);
    expect(GuidedQuizSchema.safeParse({ ...skinQuiz, extra: 1 }).success).toBe(false);
    expect(
      GuidedQuizSchema.safeParse({
        ...skinQuiz,
        leadGate: { ...skinQuiz.leadGate, consentRequired: false },
      }).success,
    ).toBe(false);
    expect(
      GuidedQuizSchema.safeParse({
        ...skinQuiz,
        leadGate: { ...skinQuiz.leadGate, channels: ["fax"] },
      }).success,
    ).toBe(false);
    expect(GuidedQuizSchema.safeParse({ ...skinQuiz, maxRecommendations: 7 }).success).toBe(false);
    expect(GuidedQuizSchema.safeParse({ ...skinQuiz, maxRecommendations: 0 }).success).toBe(false);
    expect(
      GuidedQuizSchema.safeParse({ ...skinQuiz, incentive: { couponCode: "<script>" } }).success,
    ).toBe(false);
    const markup = withSteps([
      { ...step("a", "b"), prompt: "<b>hi</b>" },
      step("b", "c"),
      step("c"),
    ]);
    expect(GuidedQuizSchema.safeParse(markup).success).toBe(false);
  });

  it("hasQuizCycle detects cycles directly", () => {
    const parsed = GuidedQuizSchema.parse(withSteps([step("a", "b"), step("b", "c"), step("c")]));
    expect(hasQuizCycle(parsed.steps)).toBe(false);
    expect(
      hasQuizCycle([...parsed.steps.slice(0, 2), { ...parsed.steps[2]!, nextStepKey: "a" }]),
    ).toBe(true);
  });
});

describe("evaluateQuizSession", () => {
  it("follows the oily branch and reports the next unanswered step with progress", () => {
    const first = evaluateQuizSession(quiz, {}, ruleset, base);
    expect(first).toMatchObject({
      ok: true,
      complete: false,
      nextStepKey: "skin-type",
      progressPercent: 0,
    });
    const second = evaluateQuizSession(quiz, { "skin-type": ["oily"] }, ruleset, base);
    expect(second).toMatchObject({
      ok: true,
      complete: false,
      nextStepKey: "shine",
      progressPercent: 33,
    });
    const dry = evaluateQuizSession(quiz, { "skin-type": ["dry"] }, ruleset, base);
    expect(dry).toMatchObject({ ok: true, complete: false, nextStepKey: "flaking" });
  });

  it("rejects answers off the chosen branch, unknown steps and options, and bad selection counts", () => {
    expect(
      evaluateQuizSession(quiz, { "skin-type": ["oily"], flaking: ["yes"] }, ruleset, base),
    ).toEqual({
      ok: false,
      error: "off_path_answer",
      stepKey: "flaking",
    });
    expect(evaluateQuizSession(quiz, { nope: ["x"] }, ruleset, base)).toMatchObject({
      error: "unknown_step",
    });
    expect(evaluateQuizSession(quiz, { "skin-type": ["combo"] }, ruleset, base)).toMatchObject({
      error: "unknown_option",
    });
    expect(
      evaluateQuizSession(quiz, { "skin-type": ["oily", "dry"] }, ruleset, base),
    ).toMatchObject({
      error: "invalid_selection",
    });
    const tooMany = { "skin-type": ["oily"], shine: ["very"], goals: ["acne", "aging", "glow"] };
    expect(evaluateQuizSession(quiz, tooMany, ruleset, base)).toMatchObject({
      error: "invalid_selection",
    });
  });

  it("derives tags and signals from answers and matches the ruleset deterministically", () => {
    const answers = { "skin-type": ["oily"], shine: ["very"], goals: ["glow", "acne"] };
    const result = evaluateQuizSession(quiz, answers, ruleset, base);
    expect(result).toMatchObject({
      ok: true,
      complete: true,
      progressPercent: 100,
      path: ["skin-type", "shine", "goals"],
      matchedRuleIds: ["oily-acne"],
      usedFallback: false,
      derivedSignals: { finish: "matte" },
      // Selections are normalized to definition order.
      zeroPartyProfile: { "skin-type": ["oily"], shine: ["very"], goals: ["acne", "glow"] },
    });
    if (!result.ok || !result.complete) throw new Error("expected complete");
    expect(result.derivedTags).toEqual(
      expect.arrayContaining(["vip", "skin:oily", "goal:acne", "goal:glow", "quiz:goals:acne"]),
    );
    expect(result.recommendations.map((r) => r.variantId)).toEqual([
      "cleanser-bha",
      "gel-matte",
      "spf-matte",
    ]);
    const again = evaluateQuizSession(
      quiz,
      { goals: ["acne", "glow"], shine: ["very"], "skin-type": ["oily"] },
      ruleset,
      base,
    );
    expect(again.ok && again.complete && again.recommendations.map((r) => r.variantId)).toEqual(
      result.recommendations.map((r) => r.variantId),
    );
  });

  it("caps recommendations at maxRecommendations and falls back when no rule matches", () => {
    const dry = evaluateQuizSession(
      quiz,
      { "skin-type": ["dry"], flaking: ["no"], goals: ["aging"] },
      ruleset,
      base,
    );
    expect(dry.ok && dry.complete && dry.recommendations.map((r) => r.variantId)).toEqual([
      "balm",
      "cream-rich",
      "serum-ha",
    ]);
    const oilyNoMatte = evaluateQuizSession(
      quiz,
      { "skin-type": ["oily"], shine: ["little"], goals: ["acne"] },
      ruleset,
      base,
    );
    expect(oilyNoMatte).toMatchObject({ usedFallback: true });
    expect(
      oilyNoMatte.ok && oilyNoMatte.complete && oilyNoMatte.recommendations.map((r) => r.variantId),
    ).toEqual(["starter-kit"]);
  });

  it("drops recommendations the catalog marks unavailable, and unlisted ones in strict mode", () => {
    const answers = { "skin-type": ["oily"], shine: ["very"], goals: ["acne"] };
    const catalog = [
      {
        productId: "p1",
        variantId: "cleanser-bha",
        priceCents: 100,
        collectionIds: [],
        available: true,
      },
      {
        productId: "p2",
        variantId: "gel-matte",
        priceCents: 100,
        collectionIds: [],
        available: false,
      },
    ];
    const loose = evaluateQuizSession(quiz, answers, ruleset, { ...base, catalog });
    expect(loose.ok && loose.complete && loose.recommendations.map((r) => r.variantId)).toEqual([
      "cleanser-bha",
      "spf-matte",
    ]);
    const strict = evaluateQuizSession(
      quiz,
      answers,
      ruleset,
      { ...base, catalog },
      { requireListedAvailability: true },
    );
    expect(strict.ok && strict.complete && strict.recommendations.map((r) => r.variantId)).toEqual([
      "cleanser-bha",
    ]);
  });
});

describe("isQuizLeadSatisfied", () => {
  const gate = quiz.leadGate!;
  it("requires explicit consent to the exact copy and a valid contact on an enabled channel", () => {
    expect(isQuizLeadSatisfied(gate, undefined)).toBe(false);
    expect(
      isQuizLeadSatisfied(gate, { email: "a@b.co", consent: false, consentText: gate.consentText }),
    ).toBe(false);
    expect(
      isQuizLeadSatisfied(gate, { email: "a@b.co", consent: true, consentText: "other" }),
    ).toBe(false);
    expect(
      isQuizLeadSatisfied(gate, {
        email: "not-an-email",
        consent: true,
        consentText: gate.consentText,
      }),
    ).toBe(false);
    expect(
      isQuizLeadSatisfied(gate, { email: "a@b.co", consent: true, consentText: gate.consentText }),
    ).toBe(true);
    expect(
      isQuizLeadSatisfied(gate, {
        phone: "+15555550123",
        consent: true,
        consentText: gate.consentText,
      }),
    ).toBe(true);
    const emailOnly = { ...gate, channels: ["email" as const] };
    expect(
      isQuizLeadSatisfied(emailOnly, {
        phone: "+15555550123",
        consent: true,
        consentText: gate.consentText,
      }),
    ).toBe(false);
  });
});
