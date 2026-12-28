"use client";

import { inline, outline, group, dismiss, buttonText, muted } from "./store-layout.js";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { CartLineInput } from "../core/cart.js";
import {
  buildRoutineCartLines,
  createQuizState,
  currentStep,
  nextStep,
  previousStep,
  quizEvaluateBody,
  quizQuestionCount,
  resetQuiz,
  selectOption,
  skipQuizLead,
  submitQuizLead,
  type QuizDefinition,
  type QuizRecommendation,
  type QuizState,
} from "../core/quiz.js";

export interface QuizResults {
  readonly recommendations: readonly (QuizRecommendation & { readonly badge?: string })[];
  readonly incentive?:
    { readonly couponCode: string; readonly label?: string | undefined } | undefined;
}

export interface GuidedQuizProps {
  readonly quiz: QuizDefinition;
  readonly findingLabel?: string;
  /** Posts the body to `/v1/quizzes/:quizKey/evaluate` and returns the completed result. */
  readonly evaluate: (body: ReturnType<typeof quizEvaluateBody>) => Promise<QuizResults>;
  readonly onAddToCart: (lines: CartLineInput[]) => unknown;
  /** Display name for a recommended variant; defaults to the variant id. */
  readonly recommendationLabel?: ((variantId: string) => ReactNode) | undefined;
}

type Fetch =
  | { readonly status: "idle" | "loading" | "error" }
  | { readonly status: "ready"; readonly results: QuizResults };

/** Accessible guided-selling quiz. All copy renders as text; nothing is injected as HTML. */
export function GuidedQuiz({
  quiz,
  evaluate,
  onAddToCart,
  recommendationLabel,
  findingLabel = "Finding your recommendations…",
}: GuidedQuizProps) {
  const [state, setState] = useState<QuizState>(() => createQuizState(quiz));
  const [notice, setNotice] = useState("");
  const [fetched, setFetched] = useState<Fetch>({ status: "idle" });
  const titleId = useId();
  const evaluateRef = useRef(evaluate);
  evaluateRef.current = evaluate;

  const body = state.phase === "results" ? JSON.stringify(quizEvaluateBody(quiz, state)) : null;
  useEffect(() => {
    if (body === null) {
      setFetched({ status: "idle" });
      return;
    }
    let live = true;
    setFetched({ status: "loading" });
    evaluateRef.current(JSON.parse(body) as ReturnType<typeof quizEvaluateBody>).then(
      (results) => live && setFetched({ status: "ready", results }),
      () => live && setFetched({ status: "error" }),
    );
    return () => {
      live = false;
    };
  }, [body]);

  const step = currentStep(quiz, state);
  const total = quizQuestionCount(quiz, state);
  const restart = () => {
    setState(resetQuiz(quiz));
    setNotice("");
  };

  const hasProducts =
    state.phase === "results" &&
    fetched.status === "ready" &&
    fetched.results.recommendations.length > 0;
  const startOver = (
    <button style={outline} type="button" onClick={restart}>
      Start over
    </button>
  );
  let content;
  if (step) {
    const selected = state.answers[step.key] ?? [];
    const inputType = step.type === "single_choice" ? "radio" : "checkbox";
    content = (
      <form
        aria-labelledby={titleId}
        onSubmit={(event) => {
          event.preventDefault();
          const moved = nextStep(quiz, state);
          setState(moved.state);
          setNotice(moved.ok ? "" : "Choose an answer to continue.");
        }}
      >
        <fieldset style={group}>
          <legend>{step.prompt}</legend>
          {step.options.map((option) => (
            <label style={inline} key={option.key}>
              <input
                type={inputType}
                name={step.key}
                value={option.key}
                checked={selected.includes(option.key)}
                onChange={() => setState((s) => selectOption(quiz, s, option.key))}
              />
              {option.label}
            </label>
          ))}
        </fieldset>
        <div style={inline}>
          {state.history.length > 1 && (
            <button
              style={outline}
              type="button"
              onClick={() => setState((s) => previousStep(quiz, s))}
            >
              Back
            </button>
          )}
          <button style={{ ...buttonText, width: "auto" }} type="submit">
            Next
          </button>
        </div>
      </form>
    );
  } else if (state.phase === "lead" && quiz.leadGate) {
    content = (
      <LeadGate
        gate={quiz.leadGate}
        onSubmit={(lead) => {
          const moved = submitQuizLead(quiz, state, lead);
          setState(moved.state);
          setNotice(moved.ok ? "" : "Enter a valid contact and agree to continue.");
        }}
        onSkip={() => setState((s) => skipQuizLead(quiz, s).state)}
        onBack={() => setState((s) => previousStep(quiz, s))}
      />
    );
  } else {
    content = (
      <Results
        fetched={fetched}
        findingLabel={findingLabel}
        startOver={startOver}
        label={recommendationLabel ?? ((id) => id)}
        onAdd={(results) => {
          const lines = buildRoutineCartLines(quiz, results.recommendations);
          if (lines.length === 0) return;
          onAddToCart(lines);
          setNotice("Added to cart.");
        }}
      />
    );
  }

  return (
    <section role="form" aria-labelledby={titleId}>
      <h2 style={{ fontSize: 14 }} id={titleId}>
        {hasProducts ? "Your recommendations" : (quiz.title ?? "Product quiz")}
      </h2>
      {step && (
        <>
          <span>
            {state.history.length} of {total}
          </span>
          <progress
            style={{
              display: "block",
              width: "100%",
              height: 12,
              borderRadius: 6,
              overflow: "hidden",
            }}
            aria-label="Quiz progress"
            max={100}
            value={Math.floor((100 * state.history.length) / total)}
          />
        </>
      )}
      <div aria-live="polite" role="status">
        {notice}
      </div>
      {content}
      {state.phase === "results" &&
        (fetched.status === "error" || (fetched.status === "ready" && !hasProducts)) &&
        startOver}
    </section>
  );
}

function LeadGate({
  gate,
  onSubmit,
  onSkip,
  onBack,
}: {
  gate: NonNullable<QuizDefinition["leadGate"]>;
  onSubmit: (lead: {
    email?: string;
    phone?: string;
    consent: boolean;
    consentText: string;
  }) => void;
  onSkip: () => void;
  onBack: () => void;
}) {
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [consent, setConsent] = useState(false);
  return (
    <form
      aria-label="Get your results"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({
          ...(email ? { email } : {}),
          ...(phone ? { phone } : {}),
          consent,
          consentText: gate.consentText,
        });
      }}
    >
      <h3>See your results</h3>
      {gate.channels.includes("email") && (
        <label>
          <span style={{ fontSize: 13 }}>Email address</span>
          <input
            type="email"
            name="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.currentTarget.value)}
          />
        </label>
      )}
      {gate.channels.includes("sms") && (
        <label>
          Phone
          <input
            type="tel"
            name="phone"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.currentTarget.value)}
          />
        </label>
      )}
      <label>
        <input
          type="checkbox"
          name="consent"
          checked={consent}
          onChange={(e) => setConsent(e.currentTarget.checked)}
        />
        {gate.consentText}
      </label>
      <div style={inline}>
        <button style={outline} type="button" onClick={onBack}>
          Back
        </button>
        <button style={{ ...buttonText, width: "auto" }} type="submit">
          See my results
        </button>
        {gate.allowSkip && (
          <button style={{ ...dismiss, ...muted }} type="button" onClick={onSkip}>
            Skip
          </button>
        )}
      </div>
    </form>
  );
}

function Results({
  fetched,
  findingLabel,
  startOver,
  label,
  onAdd,
}: {
  fetched: Fetch;
  findingLabel: string;
  startOver: ReactNode;
  label: (variantId: string) => ReactNode;
  onAdd: (results: QuizResults) => void;
}) {
  if (fetched.status === "error")
    return (
      <p role="alert" style={{ fontSize: 13 }}>
        We could not load your results. Try again.
      </p>
    );
  if (fetched.status !== "ready")
    return (
      <div role="status" style={{ display: "grid", gap: "1em" }}>
        <span>
          <span aria-hidden="true">• </span>
          {findingLabel}
        </span>
        <div
          aria-hidden="true"
          style={{
            border: "1px solid color-mix(in srgb, currentColor 16%, transparent)",
            borderRadius: 8,
          }}
        >
          {[0, 1].map((row) => (
            <div
              key={row}
              style={{
                display: "flex",
                gap: 12,
                alignItems: "center",
                padding: 12,
                borderTop: row
                  ? "1px solid color-mix(in srgb, currentColor 16%, transparent)"
                  : undefined,
              }}
            >
              <span
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 6,
                  background: "currentColor",
                  opacity: 0.09,
                }}
              />
              <span
                style={{
                  width: row ? "54%" : "40%",
                  height: 12,
                  borderRadius: 4,
                  background: "currentColor",
                  opacity: 0.09,
                }}
              />
            </div>
          ))}
        </div>
      </div>
    );
  const { recommendations, incentive } = fetched.results;
  if (recommendations.length === 0) return <p>No matching products right now</p>;
  return (
    <div>
      <ul style={{ listStyle: "none", padding: 0 }} aria-label="Recommended routine">
        {recommendations.map((item) => (
          <li style={{ ...inline, fontWeight: 500 }} key={item.variantId}>
            {label(item.variantId)}
            {item.badge && <small> {item.badge}</small>}
          </li>
        ))}
      </ul>
      {incentive && (
        <p>
          {incentive.label ?? "Your code"} <code>{incentive.couponCode}</code>
        </p>
      )}
      <div style={inline}>
        <button
          style={{ ...buttonText, width: "auto" }}
          type="button"
          onClick={() => onAdd(fetched.results)}
        >
          Add to cart
        </button>
        {startOver}
      </div>
    </div>
  );
}
