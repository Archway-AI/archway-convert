// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRoutineCartLines,
  createQuizState,
  currentStep,
  nextStep,
  previousStep,
  quizEvaluateBody,
  quizProgressPercent,
  resetQuiz,
  selectOption,
  skipQuizLead,
  submitQuizLead,
  type QuizDefinition,
  type QuizState,
} from "../src/core/quiz.js";
import { GuidedQuiz } from "../src/react/quiz.js";

const quiz: QuizDefinition = {
  key: "skin-routine",
  title: "Find your routine",
  bundleKey: "routine-bundle",
  steps: [
    {
      key: "skin-type",
      type: "single_choice",
      prompt: "What is your skin type?",
      options: [
        { key: "oily", label: "Oily", nextStepKey: "shine" },
        { key: "dry", label: "Dry", nextStepKey: "flaking" },
      ],
    },
    {
      key: "shine",
      type: "single_choice",
      prompt: "How shiny by midday?",
      nextStepKey: "goals",
      options: [
        { key: "very", label: "Very" },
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
      maxSelections: 2,
      options: [
        { key: "acne", label: "Clear breakouts" },
        { key: "aging", label: "Fine lines" },
        { key: "glow", label: "Glow" },
      ],
    },
  ],
  leadGate: {
    channels: ["email", "sms"],
    consentRequired: true,
    consentText: "Email me my routine and offers.",
  },
};

const answer = (state: QuizState, ...keys: string[]) => {
  let s = state;
  for (const key of keys) s = selectOption(quiz, s, key);
  const moved = nextStep(quiz, s);
  if (!moved.ok) throw new Error(moved.error);
  return moved.state;
};

describe("quiz controller", () => {
  it("branches, goes back, and prunes answers from an abandoned branch", () => {
    let s = createQuizState(quiz);
    expect(currentStep(quiz, s)?.key).toBe("skin-type");
    expect(nextStep(quiz, s)).toMatchObject({ ok: false, error: "selection_required" });
    s = answer(s, "dry");
    expect(currentStep(quiz, s)?.key).toBe("flaking");
    s = answer(s, "yes");
    s = previousStep(quiz, previousStep(quiz, s));
    expect(currentStep(quiz, s)?.key).toBe("skin-type");
    s = answer(s, "oily");
    expect(currentStep(quiz, s)?.key).toBe("shine");
    expect(quizProgressPercent(quiz, s)).toBe(33);
    s = answer(s, "very");
    s = answer(s, "glow", "acne", "aging");
    expect(s.phase).toBe("lead");
    expect(quizProgressPercent(quiz, s)).toBe(100);
    // The off-branch "flaking" answer is gone; multi-response keeps definition order and honors maxSelections.
    expect(quizEvaluateBody(quiz, s)).toEqual({
      answers: { "skin-type": ["oily"], shine: ["very"], goals: ["acne", "glow"] },
    });
    expect(resetQuiz(quiz)).toEqual(createQuizState(quiz));
  });

  it("toggles multi-response selections", () => {
    let s = answer(answer(createQuizState(quiz), "oily"), "little");
    s = selectOption(quiz, s, "acne");
    s = selectOption(quiz, s, "acne");
    expect(s.answers["goals"]).toBeUndefined();
  });

  it("gates results behind consented, valid contact details and only skips when allowed", () => {
    const atGate = answer(answer(answer(createQuizState(quiz), "oily"), "very"), "acne");
    const consentText = quiz.leadGate!.consentText;
    expect(
      submitQuizLead(quiz, atGate, { email: "a@b.co", consent: false, consentText }),
    ).toMatchObject({
      ok: false,
      error: "lead_invalid",
    });
    expect(
      submitQuizLead(quiz, atGate, { email: "nope", consent: true, consentText }),
    ).toMatchObject({
      ok: false,
    });
    expect(skipQuizLead(quiz, atGate)).toMatchObject({ ok: false, error: "skip_not_allowed" });
    const done = submitQuizLead(quiz, atGate, { email: " a@b.co ", consent: true, consentText });
    expect(done.ok && done.state.phase).toBe("results");
    expect(quizEvaluateBody(quiz, done.state)).toMatchObject({
      lead: { email: "a@b.co", consent: true, consentText },
    });
    const skippable = { ...quiz, leadGate: { ...quiz.leadGate!, allowSkip: true } };
    const skipped = skipQuizLead(skippable, atGate);
    expect(skipped.ok && quizEvaluateBody(skippable, skipped.state)).toMatchObject({
      skipLead: true,
    });
  });

  it("builds tagged routine cart lines", () => {
    const lines = buildRoutineCartLines(quiz, [
      {
        variantId: "cleanser",
        customAttributes: [
          { key: "_quiz_key", value: "spoof" },
          { key: "_src", value: "r1" },
        ],
      },
      { variantId: "spf", quantity: 2 },
      { variantId: "cleanser" },
    ]);
    expect(lines).toEqual([
      {
        merchandiseId: "cleanser",
        quantity: 1,
        attributes: [
          { key: "_src", value: "r1" },
          { key: "_quiz_key", value: "skin-routine" },
          { key: "_bundle_key", value: "routine-bundle" },
        ],
      },
      {
        merchandiseId: "spf",
        quantity: 2,
        attributes: [
          { key: "_quiz_key", value: "skin-routine" },
          { key: "_bundle_key", value: "routine-bundle" },
        ],
      },
    ]);
    expect(buildRoutineCartLines({ key: "q" }, [{ variantId: "v" }])[0]?.attributes).toEqual([
      { key: "_quiz_key", value: "q" },
    ]);
    expect(() => buildRoutineCartLines(quiz, [{ variantId: "v", quantity: 0 }])).toThrow(
      RangeError,
    );
  });
});

const click = (el: Element | null | undefined) => {
  if (!el) throw new Error("missing element");
  act(() => (el as HTMLElement).click());
};

describe("<GuidedQuiz>", () => {
  const container = document.createElement("div");
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === text);
  const choose = (value: string) => click(container.querySelector(`input[value="${value}"]`));
  const typeInto = (name: string, value: string) => {
    const input = container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("walks the quiz, gates on consent, and adds the routine to the cart", async () => {
    const evaluate = vi.fn(async () => ({
      recommendations: [{ variantId: "cleanser" }, { variantId: "spf", badge: "Best seller" }],
      incentive: { couponCode: "QUIZ10", label: "10% off" },
    }));
    const onAddToCart = vi.fn();
    const hostile = {
      ...quiz,
      title: "<img src=x onerror=alert(1)>",
    };
    act(() =>
      root.render(
        <GuidedQuiz
          quiz={hostile}
          evaluate={evaluate}
          onAddToCart={onAddToCart}
          recommendationLabel={(id) => id.toUpperCase()}
        />,
      ),
    );
    const form = container.querySelector('[role="form"]');
    expect(form?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("<img src=x onerror=alert(1)>");
    const live = container.querySelector('[aria-live="polite"]');
    expect(container.querySelector("legend")?.textContent).toBe("What is your skin type?");
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(2);

    click(button("Next"));
    expect(live?.textContent).toBe("Choose an answer to continue.");
    choose("oily");
    click(button("Next"));
    expect(container.querySelector("legend")?.textContent).toBe("How shiny by midday?");
    expect(container.textContent).toContain("2 of 3");
    expect(container.querySelector("progress")?.value).toBe(66);
    choose("very");
    click(button("Next"));
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
    choose("acne");
    click(button("Next"));

    expect(button("Start over")).toBeUndefined();
    expect(button("Skip")).toBeUndefined();
    typeInto("email", "shopper@example.com");
    click(button("See my results"));
    expect(live?.textContent).toBe("Enter a valid contact and agree to continue.");
    expect(evaluate).not.toHaveBeenCalled();
    click(container.querySelector('input[name="consent"]'));
    await act(async () => {
      button("See my results")!.click();
    });
    expect(evaluate).toHaveBeenCalledWith({
      answers: { "skin-type": ["oily"], shine: ["very"], goals: ["acne"] },
      lead: {
        email: "shopper@example.com",
        consent: true,
        consentText: "Email me my routine and offers.",
      },
    });
    expect(container.querySelector('[aria-label="Recommended routine"]')?.textContent).toBe(
      "CLEANSERSPF Best seller",
    );
    expect(container.querySelector("code")?.textContent).toBe("QUIZ10");

    click(button("Add to cart"));
    expect(onAddToCart).toHaveBeenCalledWith([
      expect.objectContaining({ merchandiseId: "cleanser" }),
      expect.objectContaining({ merchandiseId: "spf" }),
    ]);
    expect(live?.textContent).toBe("Added to cart.");

    click(button("Start over"));
    expect(container.querySelector("legend")?.textContent).toBe("What is your skin type?");
  });

  it("shows the store's loading message until results arrive", () => {
    act(() =>
      root.render(
        <GuidedQuiz
          quiz={{ ...quiz, leadGate: { ...quiz.leadGate!, allowSkip: true } }}
          findingLabel="Finding tableware for you…"
          evaluate={() => new Promise(() => {})}
          onAddToCart={vi.fn()}
        />,
      ),
    );
    for (const value of ["dry", "no", "glow"]) {
      choose(value);
      click(button("Next"));
    }
    click(button("Skip"));
    expect(container.textContent).toContain("Finding tableware for you…");
    expect(button("Start over")).toBeUndefined();
  });
  it("lets the shopper skip an optional gate", async () => {
    const evaluate = vi.fn(async () => ({ recommendations: [] }));
    const skippable = { ...quiz, leadGate: { ...quiz.leadGate!, allowSkip: true } };
    act(() =>
      root.render(<GuidedQuiz quiz={skippable} evaluate={evaluate} onAddToCart={vi.fn()} />),
    );
    for (const value of ["dry", "no", "glow"]) {
      choose(value);
      click(button("Next"));
    }
    await act(async () => {
      button("Skip")!.click();
    });
    expect(evaluate).toHaveBeenCalledWith({
      answers: { "skin-type": ["dry"], flaking: ["no"], goals: ["glow"] },
      skipLead: true,
    });
    expect(container.textContent).toContain("No matching products right now.");
  });
});
