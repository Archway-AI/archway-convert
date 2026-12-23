export type OnsiteSurveyChannel = "onsite_micro" | "post_review";
export type OnsiteSurveyQuestionType =
  "single_choice" | "multi_response" | "nps" | "open_ended" | "date";
export type OnsiteSurveyTrigger =
  | { type: "dwell_seconds"; minSeconds: number }
  | { type: "scroll_percent"; minPercent: number }
  | { type: "exit_intent" }
  | { type: "after_review_submit" };
export interface OnsiteSurveyOption {
  key: string;
  label: string;
}
export interface OnsiteSurveyFollowUp {
  parentOptionKey: string;
  prompt: string;
  options?: readonly OnsiteSurveyOption[] | undefined;
  allowFreeText?: boolean | undefined;
}
export interface OnsiteSurveyIncentive {
  couponCode: string;
  label?: string | undefined;
  autoApply?: boolean | undefined;
}
export interface OnsiteSurveyConfig {
  key: string;
  enabled: boolean;
  channel: OnsiteSurveyChannel;
  prompt: string;
  questionType: OnsiteSurveyQuestionType;
  options: readonly OnsiteSurveyOption[];
  maxSelections?: number | undefined;
  followUpQuestions?: readonly OnsiteSurveyFollowUp[] | undefined;
  incentive?: OnsiteSurveyIncentive | undefined;
  targeting?:
    | {
        pathPrefixes?: readonly string[] | undefined;
        countries?: readonly string[] | undefined;
        devices?: readonly string[] | undefined;
        utm?: Readonly<Record<string, string>> | undefined;
        suppressOnPaths?: readonly string[] | undefined;
      }
    | undefined;
  triggers: readonly OnsiteSurveyTrigger[];
  frequency?:
    | {
        cooldownHours?: number | undefined;
        maxImpressions?: number | undefined;
        suppressAfterResponse?: boolean | undefined;
      }
    | undefined;
}
export interface OnsiteSurveyVisitorState {
  impressions: Record<string, number>;
  lastShownAtMs: Record<string, number>;
  respondedKeys: string[];
}
export interface OnsiteSurveyInput {
  context: {
    pathname: string;
    countryCode?: string | undefined;
    device?: string | undefined;
    utm?: Readonly<Record<string, string>> | undefined;
  };
  nowMs: number;
  state?: OnsiteSurveyVisitorState | undefined;
  dwellSeconds?: number | undefined;
  scrollPercent?: number | undefined;
  exitIntent?: boolean | undefined;
  reviewSubmitted?: { reviewId: string; rating: number; productId: string } | undefined;
}
export interface OnsiteSurveyFollowUpAnswer {
  optionKeys?: readonly string[] | undefined;
  text?: string | undefined;
}
export interface OnsiteSurveyAnswer {
  optionKeys?: readonly string[] | undefined;
  score?: number | undefined;
  text?: string | undefined;
  date?: string | undefined;
  followUp?: OnsiteSurveyFollowUpAnswer | undefined;
}
export type OnsiteSurveyFailure =
  | "invalid_option"
  | "too_many_selections"
  | "invalid_score"
  | "invalid_date"
  | "invalid_text"
  | "invalid_follow_up";
export type OnsiteSurveyResult =
  | { ok: true; followUp?: OnsiteSurveyFollowUp; incentive?: OnsiteSurveyIncentive }
  | { ok: false; reason: OnsiteSurveyFailure };

const MAX_TEXT = 1000;
const DEFAULT_SUPPRESSED = ["/checkout", "/checkouts"];
const { hasOwn } = Object;
const path = (s: string) => s.split(/[?#]/, 1)[0]!.toLowerCase().replace(/\/+$/, "") || "/";
const onPath = (p: string, prefix: string) => {
  const x = path(prefix);
  return x === "/" || p === x || p.startsWith(x + "/");
};
const count = (m: Record<string, number> | undefined, key: string) =>
  m && hasOwn(m, key) ? m[key]! : undefined;

function isTargeted(config: OnsiteSurveyConfig, { context: c }: OnsiteSurveyInput) {
  const t = config.targeting ?? {};
  const p = path(c.pathname);
  return (
    !(t.suppressOnPaths ?? DEFAULT_SUPPRESSED).some((x) => onPath(p, x)) &&
    (!t.pathPrefixes || t.pathPrefixes.some((x) => onPath(p, x))) &&
    (!t.countries || (!!c.countryCode && t.countries.includes(c.countryCode))) &&
    (!t.devices || (!!c.device && t.devices.includes(c.device))) &&
    Object.entries(t.utm ?? {}).every(([k, v]) => !!c.utm && hasOwn(c.utm, k) && c.utm[k] === v)
  );
}

type TriggerInput = Pick<
  OnsiteSurveyInput,
  "dwellSeconds" | "scrollPercent" | "exitIntent" | "reviewSubmitted"
>;
const triggerMatchers: {
  [T in OnsiteSurveyTrigger["type"]]: (
    t: Extract<OnsiteSurveyTrigger, { type: T }>,
    i: TriggerInput,
    channel: OnsiteSurveyChannel,
  ) => boolean;
} = {
  dwell_seconds: (t, i) => (i.dwellSeconds ?? 0) >= t.minSeconds,
  scroll_percent: (t, i) => (i.scrollPercent ?? 0) >= t.minPercent,
  exit_intent: (_, i) => i.exitIntent === true,
  after_review_submit: (_, i, channel) => channel === "post_review" && !!i.reviewSubmitted,
};

export function evaluateOnsiteSurvey(config: OnsiteSurveyConfig, input: OnsiteSurveyInput) {
  const { key, frequency: f = {} } = config;
  const { state, nowMs } = input;
  const last = count(state?.lastShownAtMs, key);
  const reason = !config.enabled
    ? "disabled"
    : !isTargeted(config, input)
      ? "suppressed"
      : (count(state?.impressions, key) ?? 0) >= (f.maxImpressions ?? Infinity)
        ? "cap"
        : f.suppressAfterResponse && state?.respondedKeys.includes(key)
          ? "responded"
          : last !== undefined && nowMs - last < (f.cooldownHours ?? 0) * 3_600_000
            ? "cooldown"
            : undefined;
  const eligible = !reason;
  const triggered =
    eligible &&
    config.triggers.some((t) =>
      (
        triggerMatchers[t.type] as (
          t: OnsiteSurveyTrigger,
          i: TriggerInput,
          c: OnsiteSurveyChannel,
        ) => boolean
      )(t, input, config.channel),
    );
  return { eligible, triggered, reason };
}

const hasOption = (options: readonly OnsiteSurveyOption[], k: string) =>
  options.some((o) => o.key === k);
const validText = (s: unknown) =>
  typeof s === "string" && !!s.trim() && s.trim().length <= MAX_TEXT;
const isDate = (s: unknown) => {
  const d = typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) ? new Date(s) : undefined;
  return !!d && Number.isFinite(+d) && d.toISOString().startsWith(s as string);
};
const validateKeys = (
  options: readonly OnsiteSurveyOption[],
  keys: readonly string[] | undefined,
  max: number,
): OnsiteSurveyFailure | undefined =>
  !keys?.length || new Set(keys).size !== keys.length || !keys.every((k) => hasOption(options, k))
    ? "invalid_option"
    : keys.length > max
      ? "too_many_selections"
      : undefined;

const questionValidators: Record<
  OnsiteSurveyQuestionType,
  (c: OnsiteSurveyConfig, a: OnsiteSurveyAnswer) => OnsiteSurveyFailure | undefined
> = {
  single_choice: (c, a) => validateKeys(c.options, a.optionKeys, 1),
  multi_response: (c, a) => validateKeys(c.options, a.optionKeys, c.maxSelections ?? Infinity),
  nps: (_, a) =>
    Number.isInteger(a.score) && a.score! >= 0 && a.score! <= 10 ? undefined : "invalid_score",
  open_ended: (_, a) => (validText(a.text) ? undefined : "invalid_text"),
  date: (_, a) => (isDate(a.date) ? undefined : "invalid_date"),
};

export function followUpFor(config: OnsiteSurveyConfig, selectedOptionKeys: readonly string[]) {
  const first = selectedOptionKeys[0];
  return first === undefined
    ? undefined
    : config.followUpQuestions?.find((q) => q.parentOptionKey === first);
}

function followUpValid(q: OnsiteSurveyFollowUp, a: OnsiteSurveyFollowUpAnswer | undefined) {
  if (!a) return false;
  const { options = [], allowFreeText = options.length === 0 } = q;
  const hasKeys = !!a.optionKeys?.length;
  if (hasKeys) return options.length > 0 && !validateKeys(options, a.optionKeys, 1);
  return allowFreeText && validText(a.text);
}

/**
 * The incentive is revealed only when the answer is valid and, if the first selected option has a
 * follow-up, the follow-up is answered too. An answer without a follow-up answer returns
 * `{ ok: true, followUp }` and no incentive; resubmit with `followUp` set to receive the reward.
 */
export function submitOnsiteSurvey(
  config: OnsiteSurveyConfig,
  answer: OnsiteSurveyAnswer,
): OnsiteSurveyResult {
  const reason = questionValidators[config.questionType](config, answer);
  if (reason) return { ok: false, reason };
  const followUp = followUpFor(config, answer.optionKeys ?? []);
  if (followUp && !answer.followUp) return { ok: true, followUp };
  if (followUp && !followUpValid(followUp, answer.followUp))
    return { ok: false, reason: "invalid_follow_up" };
  return { ok: true, ...(config.incentive && { incentive: config.incentive }) };
}

export const recordImpression = (
  state: OnsiteSurveyVisitorState,
  key: string,
  nowMs: number,
): OnsiteSurveyVisitorState => ({
  ...state,
  impressions: { ...state.impressions, [key]: (count(state.impressions, key) ?? 0) + 1 },
  lastShownAtMs: { ...state.lastShownAtMs, [key]: nowMs },
});

export const recordResponse = (
  state: OnsiteSurveyVisitorState,
  key: string,
): OnsiteSurveyVisitorState => ({
  ...state,
  respondedKeys: state.respondedKeys.includes(key)
    ? state.respondedKeys
    : [...state.respondedKeys, key],
});
