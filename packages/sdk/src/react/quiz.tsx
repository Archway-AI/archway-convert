"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { CartLineInput } from "../core/cart.js";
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
  /** Posts the body to `/v1/quizzes/:quizKey/evaluate` and returns the completed result. */
  readonly evaluate: (body: ReturnType<typeof quizEvaluateBody>) => Promise<QuizResults>;
  readonly onAddToCart: (lines: CartLineInput[]) => unknown;
  /** Display name for a recommended variant; defaults to the variant id. */
  readonly recommendationLabel?: ((variantId: string) => string) | undefined;
}

type Fetch =
  | { readonly status: "idle" | "loading" | "error" }
  | { readonly status: "ready"; readonly results: QuizResults };

/** Accessible guided-selling quiz. All copy renders as text; nothing is injected as HTML. */
export function GuidedQuiz({ quiz, evaluate, onAddToCart, recommendationLabel }: GuidedQuizProps) {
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
  const progress = quizProgressPercent(quiz, state);
  const restart = () => {
    setState(resetQuiz(quiz));
    setNotice("");
  };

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
        <fieldset>
          <legend>{step.prompt}</legend>
          {step.options.map((option) => (
            <label key={option.key}>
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
        {state.history.length > 1 && (
          <button type="button" onClick={() => setState((s) => previousStep(quiz, s))}>
            Back
          </button>
        )}
        <button type="submit">Next</button>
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
        label={recommendationLabel ?? ((id) => id)}
        onAdd={(results) => {
          const lines = buildRoutineCartLines(quiz, results.recommendations);
          if (lines.length === 0) return;
          onAddToCart(lines);
          setNotice("Routine added to cart.");
        }}
      />
    );
  }

  return (
    <section role="form" aria-labelledby={titleId}>
      <h2 id={titleId}>{quiz.title ?? "Product quiz"}</h2>
      <progress aria-label="Quiz progress" max={100} value={progress} />
      <div aria-live="polite" role="status">
        {notice || (step ? `Question ${state.history.length}` : "")}
      </div>
      {content}
      {state.phase !== "question" && (
        <button type="button" onClick={restart}>
          Start over
        </button>
      )}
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
      {gate.channels.includes("email") && (
        <label>
          Email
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
      <button type="button" onClick={onBack}>
        Back
      </button>
      <button type="submit">See my results</button>
      {gate.allowSkip && (
        <button type="button" onClick={onSkip}>
          Skip
        </button>
      )}
    </form>
  );
}

function Results({
  fetched,
  label,
  onAdd,
}: {
  fetched: Fetch;
  label: (variantId: string) => string;
  onAdd: (results: QuizResults) => void;
}) {
  if (fetched.status === "error") return <p>We could not load your results. Try again.</p>;
  if (fetched.status !== "ready") return <p>Finding your routine…</p>;
  const { recommendations, incentive } = fetched.results;
  if (recommendations.length === 0) return <p>No matching products right now.</p>;
  return (
    <div>
      <ul aria-label="Recommended routine">
        {recommendations.map((item) => (
          <li key={item.variantId}>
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
      <button type="button" onClick={() => onAdd(fetched.results)}>
        Add routine to cart
      </button>
    </div>
  );
}
