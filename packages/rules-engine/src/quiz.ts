import { evaluateRuleset } from "./evaluator.ts";
import type {
  CatalogCandidate,
  EvaluationContext,
  LineAttribute,
  RankedCandidate,
  Ruleset,
} from "./types.ts";

/*
 * Guided-selling quiz: a small, cycle-checked step graph whose answers become an evaluation context for an
 * existing ruleset. The package must stay dependency-free (scripts/check-boundaries.mjs), so `GuidedQuizSchema`
 * is a strict hand-written validator exposing Zod's `parse` / `safeParse` surface.
 */

export const MIN_QUIZ_STEPS = 3;
export const MAX_QUIZ_STEPS = 8;
export const MAX_QUIZ_OPTIONS = 12;
export const MAX_QUIZ_RECOMMENDATIONS = 6;
const MAX_TAGS_PER_OPTION = 16;
const MAX_SIGNALS_PER_OPTION = 16;
const MAX_TEXT = 500;
const MAX_LABEL = 200;

export type QuizStepType = "single_choice" | "multi_response";
export type QuizLeadChannel = "email" | "sms";

export interface QuizOption {
  readonly key: string;
  readonly label: string;
  readonly tags?: readonly string[] | undefined;
  readonly metafieldSignals?: Readonly<Record<string, string>> | undefined;
  readonly nextStepKey?: string | undefined;
}

export interface QuizStep {
  readonly key: string;
  readonly type: QuizStepType;
  readonly prompt: string;
  readonly options: readonly QuizOption[];
  /** Where the step goes when no selected option names its own `nextStepKey`; absent ends the quiz. */
  readonly nextStepKey?: string | undefined;
  /** `multi_response` only: at most this many selections (defaults to every option). */
  readonly maxSelections?: number | undefined;
}

export interface QuizLeadGate {
  readonly channels: readonly QuizLeadChannel[];
  readonly consentRequired: true;
  readonly consentText: string;
  /** Lets the shopper see results without a lead; a skipped gate never unlocks the incentive. */
  readonly allowSkip?: boolean | undefined;
}

export interface QuizIncentive {
  readonly couponCode: string;
  readonly label?: string | undefined;
  readonly autoApply?: boolean | undefined;
}

export interface GuidedQuiz {
  readonly key: string;
  readonly title?: string | undefined;
  /** First step; defaults to `steps[0]`. */
  readonly startStepKey?: string | undefined;
  readonly steps: readonly QuizStep[];
  readonly leadGate?: QuizLeadGate | undefined;
  readonly incentive?: QuizIncentive | undefined;
  readonly rulesetKey: string;
  readonly maxRecommendations: number;
  readonly bundleKey?: string | undefined;
}

export interface QuizIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export type QuizParseResult =
  | { readonly success: true; readonly data: GuidedQuiz }
  | { readonly success: false; readonly error: { readonly issues: readonly QuizIssue[] } };

const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const SIGNAL_KEY_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
const COUPON_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UNSAFE_TEXT = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;

type Ctx = { issues: QuizIssue[] };
type Path = readonly (string | number)[];

function issue(ctx: Ctx, path: Path, message: string): void {
  ctx.issues.push({ path, message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strictKeys(ctx: Ctx, path: Path, value: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issue(ctx, [...path, key], "unrecognized key");
  }
}

function slug(ctx: Ctx, path: Path, value: unknown): string | undefined {
  if (typeof value === "string" && KEY_RE.test(value)) return value;
  issue(ctx, path, "must be a lowercase slug");
  return undefined;
}

function optionalKey(ctx: Ctx, path: Path, value: unknown): string | undefined {
  return value === undefined ? undefined : slug(ctx, path, value);
}

function text(ctx: Ctx, path: Path, value: unknown, max: number): string | undefined {
  if (typeof value === "string" && value.trim().length > 0 && value.length <= max) {
    if (!UNSAFE_TEXT.test(value)) return value;
  }
  issue(ctx, path, `must be 1..${max} characters of plain text`);
  return undefined;
}

function optionalText(ctx: Ctx, path: Path, value: unknown, max: number): string | undefined {
  return value === undefined ? undefined : text(ctx, path, value, max);
}

function uniqueKeys(ctx: Ctx, path: Path, keys: readonly (string | undefined)[], what: string) {
  const seen = new Set<string>();
  keys.forEach((k, i) => {
    if (k === undefined) return;
    if (seen.has(k)) issue(ctx, [...path, i, "key"], `duplicate ${what} key "${k}"`);
    seen.add(k);
  });
}

function parseTags(ctx: Ctx, path: Path, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_TAGS_PER_OPTION) {
    issue(ctx, path, `must be an array of at most ${MAX_TAGS_PER_OPTION} tags`);
    return undefined;
  }
  const tags = value.map((tag, i) => text(ctx, [...path, i], tag, 64));
  return tags.every((t): t is string => t !== undefined) ? [...new Set(tags)] : undefined;
}

function parseSignals(ctx: Ctx, path: Path, value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length > MAX_SIGNALS_PER_OPTION) {
    issue(ctx, path, `must be an object of at most ${MAX_SIGNALS_PER_OPTION} string signals`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (!SIGNAL_KEY_RE.test(k)) issue(ctx, [...path, k], "invalid signal key");
    const parsed = text(ctx, [...path, k], v, MAX_LABEL);
    if (parsed !== undefined) out[k] = parsed;
  }
  return out;
}

function parseOption(ctx: Ctx, path: Path, value: unknown): QuizOption | undefined {
  if (!isRecord(value)) {
    issue(ctx, path, "must be an object");
    return undefined;
  }
  strictKeys(ctx, path, value, ["key", "label", "tags", "metafieldSignals", "nextStepKey"]);
  const k = slug(ctx, [...path, "key"], value["key"]);
  const label = text(ctx, [...path, "label"], value["label"], MAX_LABEL);
  const tags = parseTags(ctx, [...path, "tags"], value["tags"]);
  const signals = parseSignals(ctx, [...path, "metafieldSignals"], value["metafieldSignals"]);
  const next = optionalKey(ctx, [...path, "nextStepKey"], value["nextStepKey"]);
  if (k === undefined || label === undefined) return undefined;
  return {
    key: k,
    label,
    ...(tags ? { tags } : {}),
    ...(signals ? { metafieldSignals: signals } : {}),
    ...(next !== undefined ? { nextStepKey: next } : {}),
  };
}

function parseStep(ctx: Ctx, path: Path, value: unknown): QuizStep | undefined {
  if (!isRecord(value)) {
    issue(ctx, path, "must be an object");
    return undefined;
  }
  strictKeys(ctx, path, value, [
    "key",
    "type",
    "prompt",
    "options",
    "nextStepKey",
    "maxSelections",
  ]);
  const k = slug(ctx, [...path, "key"], value["key"]);
  const type = value["type"];
  if (type !== "single_choice" && type !== "multi_response") {
    issue(ctx, [...path, "type"], 'must be "single_choice" or "multi_response"');
  }
  const prompt = text(ctx, [...path, "prompt"], value["prompt"], MAX_TEXT);
  const rawOptions = value["options"];
  let options: QuizOption[] | undefined;
  if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > MAX_QUIZ_OPTIONS) {
    issue(ctx, [...path, "options"], `must hold 2..${MAX_QUIZ_OPTIONS} options`);
  } else {
    const parsed = rawOptions.map((o, i) => parseOption(ctx, [...path, "options", i], o));
    uniqueKeys(
      ctx,
      [...path, "options"],
      parsed.map((o) => o?.key),
      "option",
    );
    if (parsed.every((o): o is QuizOption => o !== undefined)) options = parsed;
  }
  const next = optionalKey(ctx, [...path, "nextStepKey"], value["nextStepKey"]);
  const max = value["maxSelections"];
  if (max !== undefined) {
    const limit = options?.length ?? MAX_QUIZ_OPTIONS;
    if (type !== "multi_response") {
      issue(ctx, [...path, "maxSelections"], "only multi_response steps take maxSelections");
    } else if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1 || max > limit) {
      issue(ctx, [...path, "maxSelections"], `must be an integer 1..${limit}`);
    }
  }
  if (k === undefined || prompt === undefined || options === undefined) return undefined;
  if (type !== "single_choice" && type !== "multi_response") return undefined;
  return {
    key: k,
    type,
    prompt,
    options,
    ...(next !== undefined ? { nextStepKey: next } : {}),
    ...(typeof max === "number" && type === "multi_response" ? { maxSelections: max } : {}),
  };
}

function parseLeadGate(ctx: Ctx, path: Path, value: unknown): QuizLeadGate | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    issue(ctx, path, "must be an object");
    return undefined;
  }
  strictKeys(ctx, path, value, ["channels", "consentRequired", "consentText", "allowSkip"]);
  const channels = value["channels"];
  const validChannels =
    Array.isArray(channels) &&
    channels.length >= 1 &&
    channels.every((c) => c === "email" || c === "sms") &&
    new Set(channels).size === channels.length;
  if (!validChannels) issue(ctx, [...path, "channels"], 'must list "email" and/or "sms" once');
  if (value["consentRequired"] !== true) issue(ctx, [...path, "consentRequired"], "must be true");
  const consentText = text(ctx, [...path, "consentText"], value["consentText"], MAX_TEXT);
  const allowSkip = value["allowSkip"];
  if (allowSkip !== undefined && typeof allowSkip !== "boolean") {
    issue(ctx, [...path, "allowSkip"], "must be a boolean");
  }
  if (!validChannels || consentText === undefined || value["consentRequired"] !== true) {
    return undefined;
  }
  return {
    channels: [...(channels as QuizLeadChannel[])],
    consentRequired: true,
    consentText,
    ...(typeof allowSkip === "boolean" ? { allowSkip } : {}),
  };
}

function parseIncentive(ctx: Ctx, path: Path, value: unknown): QuizIncentive | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    issue(ctx, path, "must be an object");
    return undefined;
  }
  strictKeys(ctx, path, value, ["couponCode", "label", "autoApply"]);
  const code = value["couponCode"];
  if (typeof code !== "string" || !COUPON_RE.test(code)) {
    issue(ctx, [...path, "couponCode"], "must be 1..64 letters, digits, _ or -");
  }
  const label = optionalText(ctx, [...path, "label"], value["label"], MAX_LABEL);
  const autoApply = value["autoApply"];
  if (autoApply !== undefined && typeof autoApply !== "boolean") {
    issue(ctx, [...path, "autoApply"], "must be a boolean");
  }
  if (typeof code !== "string" || !COUPON_RE.test(code)) return undefined;
  return {
    couponCode: code,
    ...(label !== undefined ? { label } : {}),
    ...(typeof autoApply === "boolean" ? { autoApply } : {}),
  };
}

/** Every edge a step can take: its own default and each option's branch. */
function stepEdges(step: QuizStep): string[] {
  const edges = step.options.flatMap((o) => (o.nextStepKey === undefined ? [] : [o.nextStepKey]));
  if (step.nextStepKey !== undefined) edges.push(step.nextStepKey);
  return [...new Set(edges)];
}

/** True when the step graph has a directed cycle (self-loops included). Dangling edges are ignored here. */
export function hasQuizCycle(steps: readonly Pick<QuizStep, "key" | "options" | "nextStepKey">[]) {
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const state = new Map<string, 1 | 2>(); // 1 = on the DFS stack, 2 = fully explored
  const visit = (k: string): boolean => {
    const mark = state.get(k);
    if (mark === 1) return true;
    if (mark === 2) return false;
    const step = byKey.get(k);
    if (!step) return false;
    state.set(k, 1);
    for (const next of stepEdges(step as QuizStep)) if (visit(next)) return true;
    state.set(k, 2);
    return false;
  };
  return steps.some((s) => visit(s.key));
}

/** Graph checks run once every step parsed: dangling edges, cycles, and steps the start can never reach. */
function refineGraph(ctx: Ctx, quiz: GuidedQuiz): void {
  const keys = new Set(quiz.steps.map((s) => s.key));
  quiz.steps.forEach((step, i) => {
    if (step.nextStepKey !== undefined && !keys.has(step.nextStepKey)) {
      issue(ctx, ["steps", i, "nextStepKey"], `unknown step "${step.nextStepKey}"`);
    }
    step.options.forEach((option, j) => {
      if (option.nextStepKey !== undefined && !keys.has(option.nextStepKey)) {
        issue(
          ctx,
          ["steps", i, "options", j, "nextStepKey"],
          `unknown step "${option.nextStepKey}"`,
        );
      }
    });
  });
  if (quiz.startStepKey !== undefined && !keys.has(quiz.startStepKey)) {
    issue(ctx, ["startStepKey"], `unknown step "${quiz.startStepKey}"`);
    return;
  }
  if (hasQuizCycle(quiz.steps)) {
    issue(ctx, ["steps"], "step graph has a cycle");
    return;
  }
  const byKey = new Map(quiz.steps.map((s) => [s.key, s]));
  const reached = new Set<string>();
  const stack = [startKey(quiz)];
  while (stack.length > 0) {
    const k = stack.pop()!;
    if (reached.has(k)) continue;
    reached.add(k);
    const step = byKey.get(k);
    if (step) stack.push(...stepEdges(step));
  }
  quiz.steps.forEach((step, i) => {
    if (!reached.has(step.key)) issue(ctx, ["steps", i], `step "${step.key}" is unreachable`);
  });
}

function startKey(quiz: GuidedQuiz): string {
  return quiz.startStepKey ?? quiz.steps[0]!.key;
}

function parseQuiz(value: unknown): QuizParseResult {
  const ctx: Ctx = { issues: [] };
  if (!isRecord(value)) {
    return { success: false, error: { issues: [{ path: [], message: "must be an object" }] } };
  }
  strictKeys(ctx, [], value, [
    "key",
    "title",
    "startStepKey",
    "steps",
    "leadGate",
    "incentive",
    "rulesetKey",
    "maxRecommendations",
    "bundleKey",
  ]);
  const k = slug(ctx, ["key"], value["key"]);
  const title = optionalText(ctx, ["title"], value["title"], MAX_LABEL);
  const start = optionalKey(ctx, ["startStepKey"], value["startStepKey"]);
  const rawSteps = value["steps"];
  let steps: QuizStep[] | undefined;
  if (
    !Array.isArray(rawSteps) ||
    rawSteps.length < MIN_QUIZ_STEPS ||
    rawSteps.length > MAX_QUIZ_STEPS
  ) {
    issue(ctx, ["steps"], `must hold ${MIN_QUIZ_STEPS}..${MAX_QUIZ_STEPS} steps`);
  } else {
    const parsed = rawSteps.map((s, i) => parseStep(ctx, ["steps", i], s));
    uniqueKeys(
      ctx,
      ["steps"],
      parsed.map((s) => s?.key),
      "step",
    );
    if (parsed.every((s): s is QuizStep => s !== undefined)) steps = parsed;
  }
  const leadGate = parseLeadGate(ctx, ["leadGate"], value["leadGate"]);
  const incentive = parseIncentive(ctx, ["incentive"], value["incentive"]);
  const rulesetKey = slug(ctx, ["rulesetKey"], value["rulesetKey"]);
  const max = value["maxRecommendations"];
  if (
    typeof max !== "number" ||
    !Number.isSafeInteger(max) ||
    max < 1 ||
    max > MAX_QUIZ_RECOMMENDATIONS
  ) {
    issue(ctx, ["maxRecommendations"], `must be an integer 1..${MAX_QUIZ_RECOMMENDATIONS}`);
  }
  const bundleKey = optionalKey(ctx, ["bundleKey"], value["bundleKey"]);
  if (ctx.issues.length > 0 || !k || !steps || !rulesetKey || typeof max !== "number") {
    return { success: false, error: { issues: ctx.issues } };
  }
  const quiz: GuidedQuiz = {
    key: k,
    ...(title !== undefined ? { title } : {}),
    ...(start !== undefined ? { startStepKey: start } : {}),
    steps,
    ...(leadGate ? { leadGate } : {}),
    ...(incentive ? { incentive } : {}),
    rulesetKey,
    maxRecommendations: max,
    ...(bundleKey !== undefined ? { bundleKey } : {}),
  };
  refineGraph(ctx, quiz);
  return ctx.issues.length > 0
    ? { success: false, error: { issues: ctx.issues } }
    : { success: true, data: quiz };
}

export class QuizValidationError extends Error {
  readonly issues: readonly QuizIssue[];
  constructor(issues: readonly QuizIssue[]) {
    super(
      `invalid guided quiz: ${issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
    this.name = "QuizValidationError";
    this.issues = issues;
  }
}

/** Strict quiz validator: unknown keys, broken branches, cycles and unreachable steps all fail closed. */
export const GuidedQuizSchema = {
  safeParse: parseQuiz,
  parse(value: unknown): GuidedQuiz {
    const result = parseQuiz(value);
    if (!result.success) throw new QuizValidationError(result.error.issues);
    return result.data;
  },
} as const;

/** Selected option keys per answered step. */
export type QuizAnswers = Readonly<Record<string, readonly string[]>>;

/** `{ [stepKey]: selectedOptionKeys }` for the steps on the answered path, in path order. */
export type ZeroPartyProfile = Readonly<Record<string, readonly string[]>>;

export type QuizSessionError =
  "invalid_selection" | "unknown_option" | "unknown_step" | "off_path_answer";

export type QuizSessionResult =
  | {
      readonly ok: false;
      readonly error: QuizSessionError;
      readonly stepKey: string;
    }
  | {
      readonly ok: true;
      readonly complete: false;
      readonly nextStepKey: string;
      readonly path: readonly string[];
      readonly progressPercent: number;
      readonly zeroPartyProfile: ZeroPartyProfile;
    }
  | {
      readonly ok: true;
      readonly complete: true;
      readonly path: readonly string[];
      readonly progressPercent: 100;
      readonly zeroPartyProfile: ZeroPartyProfile;
      readonly derivedTags: readonly string[];
      readonly derivedSignals: Readonly<Record<string, string>>;
      readonly recommendations: readonly RankedCandidate[];
      readonly matchedRuleIds: readonly string[];
      readonly usedFallback: boolean;
    };

export interface QuizSessionOptions {
  /** Drop recommendations the catalog does not list as available (fail closed when catalog data is missing). */
  readonly requireListedAvailability?: boolean | undefined;
}

type Walk =
  | { readonly ok: false; readonly error: QuizSessionError; readonly stepKey: string }
  | {
      readonly ok: true;
      readonly path: readonly QuizStep[];
      readonly selections: readonly (readonly QuizOption[])[];
      readonly next: QuizStep | undefined;
    };

/** The step a set of selections leads to: the first selected option (in definition order) with a branch wins. */
export function resolveNextStepKey(
  step: QuizStep,
  selected: readonly string[],
): string | undefined {
  const chosen = new Set(selected);
  const branch = step.options.find((o) => chosen.has(o.key) && o.nextStepKey !== undefined);
  return branch?.nextStepKey ?? step.nextStepKey;
}

function walk(quiz: GuidedQuiz, answers: QuizAnswers): Walk {
  const byKey = new Map(quiz.steps.map((s) => [s.key, s]));
  for (const answered of Object.keys(answers)) {
    if (!byKey.has(answered)) return { ok: false, error: "unknown_step", stepKey: answered };
  }
  const path: QuizStep[] = [];
  const selections: QuizOption[][] = [];
  let current: QuizStep | undefined = byKey.get(startKey(quiz));
  // The graph is acyclic, so the walk visits each step at most once.
  while (current && Object.hasOwn(answers, current.key)) {
    const selected = answers[current.key]!;
    const max = current.type === "single_choice" ? 1 : (current.maxSelections ?? Infinity);
    if (
      !Array.isArray(selected) ||
      selected.length < 1 ||
      selected.length > max ||
      new Set(selected).size !== selected.length
    ) {
      return { ok: false, error: "invalid_selection", stepKey: current.key };
    }
    const options = new Map(current.options.map((o) => [o.key, o]));
    if (selected.some((k) => typeof k !== "string" || !options.has(k))) {
      return { ok: false, error: "unknown_option", stepKey: current.key };
    }
    path.push(current);
    // Selections are kept in definition order so equal answer sets always derive the same context.
    selections.push(current.options.filter((o) => selected.includes(o.key)));
    const nextKey = resolveNextStepKey(current, selected);
    current = nextKey === undefined ? undefined : byKey.get(nextKey);
  }
  const onPath = new Set(path.map((s) => s.key));
  const stray = Object.keys(answers).find((k) => !onPath.has(k));
  if (stray !== undefined) return { ok: false, error: "off_path_answer", stepKey: stray };
  return { ok: true, path, selections, next: current };
}

/** Longest number of steps from `key` to the end, inclusive. */
function remainingSteps(quiz: GuidedQuiz, key: string, memo = new Map<string, number>()): number {
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const step = quiz.steps.find((s) => s.key === key);
  const depth = step
    ? 1 + Math.max(0, ...stepEdges(step).map((next) => remainingSteps(quiz, next, memo)))
    : 0;
  memo.set(key, depth);
  return depth;
}

function isAvailable(
  candidate: RankedCandidate,
  catalog: readonly CatalogCandidate[],
  strict: boolean,
) {
  const listing = catalog.find((c) => c.variantId === candidate.variantId);
  return listing ? listing.available : !strict;
}

/**
 * Walks the answered path, then either names the next unanswered step or, once the path ends, derives an
 * evaluation context from the answers and runs the quiz's ruleset over it.
 *
 * Derived context: every selected option's tags join `customer.tags`; its `metafieldSignals` become
 * `metadata` entries and `quiz.<key>` cart attributes (later steps win a key collision). Each step also adds a
 * `quiz:<stepKey>:<optionKey>` tag so rules can target an exact answer.
 */
export function evaluateQuizSession(
  quiz: GuidedQuiz,
  answers: QuizAnswers,
  ruleset: Ruleset,
  baseContext: EvaluationContext,
  options: QuizSessionOptions = {},
): QuizSessionResult {
  const walked = walk(quiz, answers);
  if (!walked.ok) return walked;
  const pathKeys = walked.path.map((s) => s.key);
  const zeroPartyProfile: Record<string, readonly string[]> = {};
  walked.path.forEach((step, i) => {
    zeroPartyProfile[step.key] = walked.selections[i]!.map((o) => o.key);
  });
  if (walked.next) {
    const remaining = remainingSteps(quiz, walked.next.key);
    return {
      ok: true,
      complete: false,
      nextStepKey: walked.next.key,
      path: pathKeys,
      progressPercent: Math.floor((100 * pathKeys.length) / (pathKeys.length + remaining)),
      zeroPartyProfile,
    };
  }

  const tags = new Set(baseContext.customer?.tags ?? []);
  const signals: Record<string, string> = {};
  walked.path.forEach((step, i) => {
    for (const option of walked.selections[i]!) {
      tags.add(`quiz:${step.key}:${option.key}`);
      for (const tag of option.tags ?? []) tags.add(tag);
      Object.assign(signals, option.metafieldSignals);
    }
  });
  const derivedTags = [...tags].toSorted();
  const signalAttributes: LineAttribute[] = Object.entries(signals).map(([k, value]) => ({
    key: `quiz.${k}`,
    value,
  }));
  const signalKeys = new Set(signalAttributes.map((a) => a.key));
  const derived: EvaluationContext = {
    ...baseContext,
    customer: { ...baseContext.customer, tags: derivedTags },
    metadata: { ...baseContext.metadata, ...signals },
    cartAttributes: [
      ...(baseContext.cartAttributes ?? []).filter((a) => !signalKeys.has(a.key)),
      ...signalAttributes,
    ],
  };
  const result = evaluateRuleset(ruleset, derived);
  const catalog = baseContext.catalog ?? [];
  const strict = options.requireListedAvailability === true;
  const recommendations = result.candidates
    .filter((candidate) => isAvailable(candidate, catalog, strict))
    .slice(0, quiz.maxRecommendations);
  return {
    ok: true,
    complete: true,
    path: pathKeys,
    progressPercent: 100,
    zeroPartyProfile,
    derivedTags,
    derivedSignals: signals,
    recommendations,
    matchedRuleIds: result.matchedRuleIds,
    usedFallback: result.usedFallback,
  };
}

export interface QuizLeadSubmission {
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly consent: boolean;
  /** The consent copy the shopper was shown; must match the gate's exactly. */
  readonly consentText: string;
}

const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]{1,185}\.[A-Za-z]{2,63}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;

/** True when the lead affirmatively consents to the gate's exact copy and supplies a valid contact for an enabled channel. */
export function isQuizLeadSatisfied(gate: QuizLeadGate, lead: QuizLeadSubmission | undefined) {
  if (!lead || lead.consent !== true || lead.consentText !== gate.consentText) return false;
  const email = gate.channels.includes("email") && EMAIL_RE.test(lead.email ?? "");
  const sms = gate.channels.includes("sms") && E164_RE.test(lead.phone ?? "");
  const strayEmail = lead.email !== undefined && !EMAIL_RE.test(lead.email);
  const strayPhone = lead.phone !== undefined && !E164_RE.test(lead.phone);
  return (email || sms) && !strayEmail && !strayPhone;
}
