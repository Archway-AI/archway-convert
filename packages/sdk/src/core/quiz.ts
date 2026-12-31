import type { CartLineInput, LineAttribute } from "./cart.js";

/*
 * Shopper-side guided quiz controller. Pure and immutable: every transition returns a new state. The server
 * (`POST /v1/quizzes/:quizKey/evaluate`) stays the authority for branching, recommendations and the incentive;
 * this controller mirrors the branching so the UI can move without a round trip per click.
 */

export interface QuizOptionView {
  readonly key: string;
  readonly label: string;
  readonly nextStepKey?: string | undefined;
}

export interface QuizStepView {
  readonly key: string;
  readonly type: "single_choice" | "multi_response";
  readonly prompt: string;
  readonly options: readonly QuizOptionView[];
  readonly nextStepKey?: string | undefined;
  readonly maxSelections?: number | undefined;
}

export interface QuizLeadGateView {
  readonly channels: readonly ("email" | "sms")[];
  readonly consentRequired: true;
  readonly consentText: string;
  readonly allowSkip?: boolean | undefined;
}

/** The storefront-safe part of a guided quiz definition. */
export interface QuizDefinition {
  readonly key: string;
  readonly title?: string | undefined;
  readonly startStepKey?: string | undefined;
  readonly steps: readonly QuizStepView[];
  readonly leadGate?: QuizLeadGateView | undefined;
  readonly bundleKey?: string | undefined;
}

export interface QuizLead {
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly consent: boolean;
  readonly consentText: string;
}

export type QuizPhase = "question" | "lead" | "results";

export interface QuizState {
  readonly phase: QuizPhase;
  /** Steps on the current path, in order; the last one is current while `phase` is "question". */
  readonly history: readonly string[];
  readonly answers: Readonly<Record<string, readonly string[]>>;
  readonly lead?: QuizLead | undefined;
  readonly leadSkipped: boolean;
}

export type QuizTransition =
  | { readonly ok: true; readonly state: QuizState }
  | {
      readonly ok: false;
      readonly state: QuizState;
      readonly error: "selection_required" | "lead_invalid" | "skip_not_allowed" | "wrong_phase";
    };

export const QUIZ_KEY_ATTRIBUTE = "_quiz_key";
export const BUNDLE_KEY_ATTRIBUTE = "_bundle_key";

function stepByKey(quiz: QuizDefinition, key: string | undefined): QuizStepView | undefined {
  return key === undefined ? undefined : quiz.steps.find((s) => s.key === key);
}

function firstStep(quiz: QuizDefinition): QuizStepView {
  const step = stepByKey(quiz, quiz.startStepKey) ?? quiz.steps[0];
  if (!step) throw new RangeError("Quiz has no steps");
  return step;
}

export function createQuizState(quiz: QuizDefinition): QuizState {
  return { phase: "question", history: [firstStep(quiz).key], answers: {}, leadSkipped: false };
}

export function currentStep(quiz: QuizDefinition, state: QuizState): QuizStepView | undefined {
  return state.phase === "question" ? stepByKey(quiz, state.history.at(-1)) : undefined;
}

/** First selected option (definition order) with a branch wins, else the step's default; undefined ends the quiz. */
export function resolveNextStepKey(step: QuizStepView, selected: readonly string[]) {
  const chosen = new Set(selected);
  return (
    step.options.find((o) => chosen.has(o.key) && o.nextStepKey !== undefined)?.nextStepKey ??
    step.nextStepKey
  );
}

function maxSelections(step: QuizStepView): number {
  return step.type === "single_choice" ? 1 : (step.maxSelections ?? step.options.length);
}

/** Single choice replaces the selection; multi response toggles, ignoring picks beyond `maxSelections`. */
export function selectOption(quiz: QuizDefinition, state: QuizState, optionKey: string): QuizState {
  const step = currentStep(quiz, state);
  if (!step || !step.options.some((o) => o.key === optionKey)) return state;
  const previous = state.answers[step.key] ?? [];
  let selected: string[];
  if (step.type === "single_choice") {
    selected = [optionKey];
  } else if (previous.includes(optionKey)) {
    selected = previous.filter((k) => k !== optionKey);
  } else if (previous.length < maxSelections(step)) {
    selected = [...previous, optionKey];
  } else {
    return state;
  }
  const ordered = step.options.filter((o) => selected.includes(o.key)).map((o) => o.key);
  const answers: Record<string, readonly string[]> = { ...state.answers, [step.key]: ordered };
  if (ordered.length === 0) delete answers[step.key];
  return { ...state, answers };
}

/** Answers on the current path only, so a branch change never sends stale answers to the server. */
function pathAnswers(state: QuizState, path: readonly string[]) {
  const kept: Record<string, readonly string[]> = {};
  for (const key of path) {
    const answer = state.answers[key];
    if (answer) kept[key] = answer;
  }
  return kept;
}

export function nextStep(quiz: QuizDefinition, state: QuizState): QuizTransition {
  const step = currentStep(quiz, state);
  if (!step) return { ok: false, state, error: "wrong_phase" };
  const selected = state.answers[step.key] ?? [];
  if (selected.length === 0) return { ok: false, state, error: "selection_required" };
  const next = stepByKey(quiz, resolveNextStepKey(step, selected));
  if (next) {
    // Answers further down a previously taken branch are kept so Back/Next restores them only on that branch.
    return { ok: true, state: { ...state, history: [...state.history, next.key] } };
  }
  const answers = pathAnswers(state, state.history);
  return {
    ok: true,
    state: { ...state, answers, phase: quiz.leadGate ? "lead" : "results" },
  };
}

export function previousStep(_quiz: QuizDefinition, state: QuizState): QuizState {
  if (state.phase !== "question") {
    return { ...state, phase: "question", lead: undefined, leadSkipped: false };
  }
  if (state.history.length <= 1) return state;
  return { ...state, history: state.history.slice(0, -1) };
}

export function resetQuiz(quiz: QuizDefinition): QuizState {
  return createQuizState(quiz);
}

/** Longest remaining path from a step, counting the step itself. */
function remaining(quiz: QuizDefinition, key: string, seen = new Set<string>()): number {
  const step = stepByKey(quiz, key);
  if (!step || seen.has(key)) return 0;
  const nextSeen = new Set(seen).add(key);
  const edges = [
    ...step.options.flatMap((o) => (o.nextStepKey ? [o.nextStepKey] : [])),
    ...(step.nextStepKey ? [step.nextStepKey] : []),
  ];
  return 1 + Math.max(0, ...edges.map((e) => remaining(quiz, e, nextSeen)));
}

export function quizQuestionCount(quiz: QuizDefinition, state: QuizState) {
  return state.history.length - 1 + remaining(quiz, state.history.at(-1) ?? "");
}

export function quizProgressPercent(quiz: QuizDefinition, state: QuizState): number {
  if (state.phase !== "question") return 100;
  const done = state.history.length - 1;
  const total = quizQuestionCount(quiz, state);
  return total === 0 ? 0 : Math.floor((100 * done) / total);
}

const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]{1,185}\.[A-Za-z]{2,63}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;

/** Mirrors the server's lead check: consent to the exact copy plus a valid contact on an enabled channel. */
export function validateQuizLead(gate: QuizLeadGateView, lead: QuizLead): boolean {
  if (lead.consent !== true || lead.consentText !== gate.consentText) return false;
  const email = lead.email?.trim() || undefined;
  const phone = lead.phone?.trim() || undefined;
  if (email !== undefined && !EMAIL_RE.test(email)) return false;
  if (phone !== undefined && !E164_RE.test(phone)) return false;
  return (
    (gate.channels.includes("email") && email !== undefined) ||
    (gate.channels.includes("sms") && phone !== undefined)
  );
}

export function submitQuizLead(
  quiz: QuizDefinition,
  state: QuizState,
  lead: QuizLead,
): QuizTransition {
  if (state.phase !== "lead" || !quiz.leadGate) return { ok: false, state, error: "wrong_phase" };
  const normalized: QuizLead = {
    consent: lead.consent,
    consentText: lead.consentText,
    ...(lead.email?.trim() ? { email: lead.email.trim() } : {}),
    ...(lead.phone?.trim() ? { phone: lead.phone.trim() } : {}),
  };
  if (!validateQuizLead(quiz.leadGate, normalized))
    return { ok: false, state, error: "lead_invalid" };
  return { ok: true, state: { ...state, phase: "results", lead: normalized, leadSkipped: false } };
}

export function skipQuizLead(quiz: QuizDefinition, state: QuizState): QuizTransition {
  if (state.phase !== "lead") return { ok: false, state, error: "wrong_phase" };
  if (quiz.leadGate?.allowSkip !== true) return { ok: false, state, error: "skip_not_allowed" };
  return { ok: true, state: { ...state, phase: "results", leadSkipped: true } };
}

/** The request body for `POST /v1/quizzes/:quizKey/evaluate` at the current state. */
export function quizEvaluateBody(quiz: QuizDefinition, state: QuizState) {
  const path = state.phase === "question" ? state.history.slice(0, -1) : state.history;
  return {
    answers: pathAnswers(state, path),
    ...(state.lead ? { lead: state.lead } : {}),
    ...(state.leadSkipped ? { skipLead: true } : {}),
  };
}

export interface QuizRecommendation {
  readonly variantId: string;
  readonly quantity?: number | undefined;
  readonly customAttributes?: readonly LineAttribute[] | undefined;
}

const RESERVED = new Set([QUIZ_KEY_ATTRIBUTE, BUNDLE_KEY_ATTRIBUTE]);

/** One-click "Add routine to cart": every recommendation as a line tagged with the quiz and optional bundle key. */
export function buildRoutineCartLines(
  quiz: Pick<QuizDefinition, "key" | "bundleKey">,
  recommendations: readonly QuizRecommendation[],
): CartLineInput[] {
  const seen = new Set<string>();
  const lines: CartLineInput[] = [];
  for (const item of recommendations) {
    if (!item.variantId || seen.has(item.variantId)) continue;
    const quantity = item.quantity ?? 1;
    if (!Number.isSafeInteger(quantity) || quantity < 1) throw new RangeError("Invalid quantity");
    seen.add(item.variantId);
    lines.push({
      merchandiseId: item.variantId,
      quantity,
      attributes: [
        ...(item.customAttributes ?? []).filter((a) => !RESERVED.has(a.key)),
        { key: QUIZ_KEY_ATTRIBUTE, value: quiz.key },
        ...(quiz.bundleKey ? [{ key: BUNDLE_KEY_ATTRIBUTE, value: quiz.bundleKey }] : []),
      ],
    });
  }
  return lines;
}
