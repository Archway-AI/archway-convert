// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateOnsiteSurvey,
  followUpFor,
  recordImpression,
  recordResponse,
  submitOnsiteSurvey,
  type OnsiteSurveyConfig,
  type OnsiteSurveyInput,
  type OnsiteSurveyVisitorState,
} from "../src/core/onsite-survey.js";
import { OnsiteMicroSurvey } from "../src/react/onsite-survey.js";

const options = [
  { key: "price", label: "Price" },
  { key: "fit", label: "Fit" },
  { key: "other", label: "Other" },
];
const base: OnsiteSurveyConfig = {
  key: "why",
  enabled: true,
  channel: "onsite_micro",
  prompt: "Why are you here?",
  questionType: "single_choice",
  options,
  followUpQuestions: [
    {
      parentOptionKey: "price",
      prompt: "Which price?",
      options: [{ key: "high", label: "Too high" }],
    },
    { parentOptionKey: "fit", prompt: "Tell us more", allowFreeText: true },
  ],
  incentive: { couponCode: "THANKS10", label: "10% off" },
  triggers: [{ type: "dwell_seconds", minSeconds: 5 }],
};
const empty: OnsiteSurveyVisitorState = { impressions: {}, lastShownAtMs: {}, respondedKeys: [] };
const input = (over: Partial<OnsiteSurveyInput> = {}): OnsiteSurveyInput => ({
  context: { pathname: "/products/a" },
  nowMs: 10_000_000,
  dwellSeconds: 10,
  ...over,
});
const evaluate = (config: Partial<OnsiteSurveyConfig>, over?: Partial<OnsiteSurveyInput>) =>
  evaluateOnsiteSurvey({ ...base, ...config }, input(over));

describe("frequency", () => {
  it("stops at maxImpressions", () => {
    const state = recordImpression(recordImpression(empty, "why", 1), "why", 2);
    expect(evaluate({ frequency: { maxImpressions: 2 } }, { state }).reason).toBe("cap");
    expect(evaluate({ frequency: { maxImpressions: 3 } }, { state }).eligible).toBe(true);
  });
  it("waits out cooldownHours, then allows again", () => {
    const state = recordImpression(empty, "why", 0);
    const f = { frequency: { cooldownHours: 1 } };
    expect(evaluate(f, { state, nowMs: 3_599_999 }).reason).toBe("cooldown");
    expect(evaluate(f, { state, nowMs: 3_600_000 })).toMatchObject({ eligible: true });
  });
  it("suppresses after a response only when configured", () => {
    const state = recordResponse(empty, "why");
    expect(evaluate({ frequency: { suppressAfterResponse: true } }, { state }).reason).toBe(
      "responded",
    );
    expect(evaluate({}, { state }).eligible).toBe(true);
  });
  it("reports disabled surveys", () => {
    expect(evaluate({ enabled: false })).toMatchObject({ eligible: false, reason: "disabled" });
  });
  it("records state immutably", () => {
    const next = recordResponse(recordImpression(empty, "why", 5), "why");
    expect(empty).toEqual({ impressions: {}, lastShownAtMs: {}, respondedKeys: [] });
    expect(next).toEqual({
      impressions: { why: 1 },
      lastShownAtMs: { why: 5 },
      respondedKeys: ["why"],
    });
  });
});

describe("targeting", () => {
  it("suppresses checkout paths by default and honors an override", () => {
    for (const pathname of ["/checkout", "/checkouts/abc", "/Checkout/"])
      expect(evaluate({}, { context: { pathname } }).reason).toBe("suppressed");
    expect(evaluate({}, { context: { pathname: "/checkout-guide" } }).eligible).toBe(true);
    expect(
      evaluate({ targeting: { suppressOnPaths: [] } }, { context: { pathname: "/checkout" } })
        .eligible,
    ).toBe(true);
  });
  it("requires matching path prefix, country, device and utm", () => {
    const t = {
      pathPrefixes: ["/products"],
      countries: ["US"],
      devices: ["mobile"],
      utm: { utm_source: "ig" },
    };
    const context = {
      pathname: "/products/a",
      countryCode: "US",
      device: "mobile",
      utm: { utm_source: "ig" },
    };
    expect(evaluate({ targeting: t }, { context }).eligible).toBe(true);
    for (const bad of [
      { pathname: "/blog" },
      { countryCode: "CA" },
      { device: "desktop" },
      { utm: { utm_source: "tw" } },
      { utm: undefined },
    ])
      expect(evaluate({ targeting: t }, { context: { ...context, ...bad } }).reason).toBe(
        "suppressed",
      );
  });
});

describe("triggers", () => {
  it("fires on dwell and scroll thresholds", () => {
    expect(evaluate({}, { dwellSeconds: 4 })).toMatchObject({ eligible: true, triggered: false });
    expect(evaluate({}, { dwellSeconds: 5 }).triggered).toBe(true);
    const scroll = { triggers: [{ type: "scroll_percent", minPercent: 50 }] } as const;
    expect(evaluate(scroll, { scrollPercent: 49 }).triggered).toBe(false);
    expect(evaluate(scroll, { scrollPercent: 50 }).triggered).toBe(true);
  });
  it("fires on exit intent only when signalled", () => {
    const t = { triggers: [{ type: "exit_intent" }] } as const;
    expect(evaluate(t).triggered).toBe(false);
    expect(evaluate(t, { exitIntent: true }).triggered).toBe(true);
  });
  it("fires after_review_submit only on post_review with a submitted review", () => {
    const t = { triggers: [{ type: "after_review_submit" }] } as const;
    const reviewSubmitted = { reviewId: "r1", rating: 5, productId: "p1" };
    expect(evaluate({ ...t, channel: "post_review" }, { reviewSubmitted }).triggered).toBe(true);
    expect(evaluate({ ...t, channel: "post_review" }).triggered).toBe(false);
    expect(evaluate({ ...t, channel: "onsite_micro" }, { reviewSubmitted }).triggered).toBe(false);
  });
  it("never triggers an ineligible survey", () => {
    const state = recordImpression(empty, "why", 0);
    expect(evaluate({ frequency: { maxImpressions: 1 } }, { state }).triggered).toBe(false);
  });
});

describe("branching and incentive", () => {
  it("returns the follow-up for the first selected option", () => {
    expect(followUpFor(base, ["price", "fit"])?.prompt).toBe("Which price?");
    expect(followUpFor(base, ["other"])).toBeUndefined();
    expect(followUpFor(base, [])).toBeUndefined();
  });
  it("withholds the coupon until the follow-up is answered", () => {
    const first = submitOnsiteSurvey(base, { optionKeys: ["price"] });
    expect(first).toEqual({ ok: true, followUp: base.followUpQuestions![0] });
    expect(first).not.toHaveProperty("incentive");
    expect(
      submitOnsiteSurvey(base, { optionKeys: ["price"], followUp: { optionKeys: ["nope"] } }),
    ).toEqual({ ok: false, reason: "invalid_follow_up" });
    expect(
      submitOnsiteSurvey(base, { optionKeys: ["price"], followUp: { optionKeys: ["high"] } }),
    ).toEqual({ ok: true, incentive: base.incentive });
    expect(
      submitOnsiteSurvey(base, { optionKeys: ["fit"], followUp: { text: "  runs small " } }),
    ).toMatchObject({ ok: true, incentive: base.incentive });
  });
  it("reveals the coupon right away when no follow-up applies", () => {
    expect(submitOnsiteSurvey(base, { optionKeys: ["other"] })).toEqual({
      ok: true,
      incentive: base.incentive,
    });
  });
});

const reason = (c: Partial<OnsiteSurveyConfig>, a: Parameters<typeof submitOnsiteSurvey>[1]) => {
  const r = submitOnsiteSurvey({ ...base, followUpQuestions: [], ...c }, a);
  return r.ok ? "ok" : r.reason;
};

describe("answer validation", () => {
  it("checks choice answers against the options", () => {
    expect(reason({}, { optionKeys: ["bogus"] })).toBe("invalid_option");
    expect(reason({}, { optionKeys: [] })).toBe("invalid_option");
    expect(reason({}, { optionKeys: ["price", "fit"] })).toBe("too_many_selections");
    const multi = { questionType: "multi_response", maxSelections: 2 } as const;
    expect(reason(multi, { optionKeys: ["price", "fit"] })).toBe("ok");
    expect(reason(multi, { optionKeys: ["price", "fit", "other"] })).toBe("too_many_selections");
    expect(reason(multi, { optionKeys: ["price", "price"] })).toBe("invalid_option");
  });
  it("checks nps as an integer from 0 to 10", () => {
    const nps = { questionType: "nps", options: [] } as const;
    expect(reason(nps, { score: 0 })).toBe("ok");
    expect(reason(nps, { score: 10 })).toBe("ok");
    for (const score of [11, -1, 7.5, Number.NaN])
      expect(reason(nps, { score })).toBe("invalid_score");
    expect(reason(nps, {})).toBe("invalid_score");
  });
  it("checks dates as real YYYY-MM-DD days", () => {
    const date = { questionType: "date", options: [] } as const;
    expect(reason(date, { date: "2026-02-28" })).toBe("ok");
    for (const d of ["2026-02-30", "26-01-01", "2026/01/01", ""])
      expect(reason(date, { date: d })).toBe("invalid_date");
  });
  it("trims and bounds open-ended text", () => {
    const open = { questionType: "open_ended", options: [] } as const;
    expect(reason(open, { text: "  hi  " })).toBe("ok");
    expect(reason(open, { text: "   " })).toBe("invalid_text");
    expect(reason(open, { text: "x".repeat(1001) })).toBe("invalid_text");
  });
});

const click = (el: Element | null | undefined) => act(() => (el as HTMLElement).click());

describe("OnsiteMicroSurvey", () => {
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
  const render = (c: Partial<OnsiteSurveyConfig>) =>
    act(() => root.render(<OnsiteMicroSurvey config={{ ...base, ...c }} />));
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === text);

  it("walks answer, follow-up and coupon in an accessible dialog", () => {
    const onSubmit = vi.fn();
    act(() => root.render(<OnsiteMicroSurvey config={base} onSubmit={onSubmit} />));
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(
      "Why are you here?",
    );
    expect(container.textContent).not.toContain("THANKS10");

    click(button("Submit"));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    click(container.querySelector('input[value="price"]'));
    click(button("Submit"));
    expect(container.textContent).toContain("Which price?");
    expect(container.textContent).toContain("Close survey");
    expect(container.textContent).not.toContain("THANKS10");

    click(container.querySelector('input[value="high"]'));
    click(button("Submit"));
    expect(container.textContent).toContain("10% off");
    expect(container.querySelector("code")?.textContent).toBe("THANKS10");
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Close survey");
  });

  it("dismisses a follow-up without submitting a second answer", () => {
    const onDismiss = vi.fn(),
      onSubmit = vi.fn();
    act(() =>
      root.render(<OnsiteMicroSurvey config={base} onSubmit={onSubmit} onDismiss={onDismiss} />),
    );
    click(container.querySelector('input[value="price"]'));
    click(button("Submit"));
    expect(container.textContent).toContain("Which price?");
    click(button("Close survey"));
    expect(onDismiss).toHaveBeenCalledWith(base.key);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
  it("renders every question type", () => {
    render({ questionType: "multi_response" });
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
    render({ questionType: "single_choice" });
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(3);
    render({ questionType: "nps", options: [] });
    expect(container.querySelectorAll('[aria-label="Score from 0 to 10"] button')).toHaveLength(11);
    render({ questionType: "open_ended", options: [] });
    expect(container.querySelector("textarea")).not.toBeNull();
    render({ questionType: "date", options: [] });
    expect(container.querySelector('input[type="date"]')).not.toBeNull();
  });

  it("renders prompts as literal text and dismisses", () => {
    const onDismiss = vi.fn();
    const prompt = "<img src=x onerror=alert(1)>";
    act(() =>
      root.render(<OnsiteMicroSurvey config={{ ...base, prompt }} onDismiss={onDismiss} />),
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(prompt);
    click(container.querySelector('[aria-label="Close survey"]'));
    expect(onDismiss).toHaveBeenCalledWith("why");
    expect(container.textContent).toBe("");
  });
});
