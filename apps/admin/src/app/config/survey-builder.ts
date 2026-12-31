import {
  OTHER_OPTION_KEY,
  resolveCommerceSurveyChoiceOptions,
} from "@archwayai/convert-config/survey-delivery";
import {
  entries,
  fail,
  failed,
  findEntry,
  isObject,
  KEY_RE,
  numeric,
  objects,
  plain,
  slug,
  splitList,
  str,
  uniqueKey,
  upsert,
  wholeNumber,
  type Built,
  type BuiltEntry,
  type Failure,
  type Json,
} from "./promo-builder";

export const questionTypes = [
  ["single_choice", "Single choice"],
  ["multi_response", "Multiple choice"],
  ["nps", "Net Promoter Score"],
  ["open_ended", "Open ended"],
  ["date", "Date"],
] as const;

/** The name merchants see for a question type, such as "Single choice". */
export function questionTypeLabel(type: string) {
  const words = type.replaceAll("_", " ");
  return (
    questionTypes.find(([known]) => known === type)?.[1] ??
    words.charAt(0).toUpperCase() + words.slice(1)
  );
}

export const surveySlots = [
  ["thank_you_after_details", "Thank-you page"],
  ["order_status_after_details", "Order status page"],
] as const;

const DEFAULT_SLOT = surveySlots[0][0];

export const ANSWER_LENGTH = 80;
export type OptionRow = { readonly key?: string; readonly label: string };

/** Settings marked optional keep their saved value when a form leaves them out. */
export interface SurveyForm {
  readonly key: string;
  readonly enabled?: boolean;
  readonly prompt: string;
  readonly questionType: (typeof questionTypes)[number][0];
  readonly options: string;
  /** Takes precedence over `options`. A row's `key` is permanent, so its label can change freely. */
  readonly optionRows?: readonly OptionRow[];
  readonly couponCode: string;
  readonly slot?: (typeof surveySlots)[number][0];
  readonly allowOther?: boolean;
  readonly otherLabel?: string;
  readonly randomizeOptions?: boolean;
  readonly skipReturningCustomers?: boolean;
  readonly maxSelections?: string;
  readonly incentiveLabel?: string;
}

export const surveyDefaults: SurveyForm = {
  key: "new-survey",
  prompt: "What brought you to the store today?",
  questionType: "single_choice",
  options: "Search, Social media, Friend or family",
  couponCode: "",
};

export const isChoice = (type: unknown) => type === "single_choice" || type === "multi_response";

/** The schema treats a survey without a type as a single choice. */
export const questionTypeOf = (entry: Json) => entry["questionType"] ?? "single_choice";

const allowsOther = (entry: Json) =>
  isChoice(questionTypeOf(entry)) && entry["allowOther"] !== false;

/** Whether a saved option uses the key that the write-in choice needs. */
export const hasReservedOption = (entry: Json) =>
  allowsOther(entry) && objects(entry["options"]).some(({ key }) => key === OTHER_OPTION_KEY);

/** How many answers a shopper can pick at most: the options Commerce delivers plus the write-in choice. */
export const selectableCount = (entry: Json) =>
  resolveCommerceSurveyChoiceOptions(
    objects(entry["options"]).map(({ key, label }) => ({ key: str(key), label: str(label) })),
    allowsOther(entry),
    undefined,
  ).selectableCount;

/** Whether surveys can be merged in: a missing list is fine, any other value must not be replaced. */
export const hasSurveyList = (profile: Json) =>
  profile["surveys"] === undefined || Array.isArray(profile["surveys"]);

/** Pairs comma-separated labels with saved options so recorded answers keep their keys. */
function matchOptions(labels: readonly string[], saved: readonly Json[]): OptionRow[] {
  const free = new Map(saved.map((option) => [str(option["key"]), str(option["label"])]));
  const matched = labels.map((label): OptionRow => {
    const hit = [...free].find(([, name]) => name.toLowerCase() === label.toLowerCase());
    if (!hit) return { label };
    free.delete(hit[0]);
    return { key: hit[0], label };
  });
  return matched.map((row) => {
    if (row.key !== undefined) return row;
    const id = slug(row.label);
    const keys = [...free.keys()].filter(Boolean);
    const key =
      id &&
      (keys.find((k) => k === id) ??
        keys
          .filter((k) => id.startsWith(k + "-") || k.startsWith(id + "-"))
          .toSorted((a, b) => b.length - a.length)[0]);
    if (!key) return row;
    free.delete(key);
    return { key, label: row.label };
  });
}

function surveyOptions(form: SurveyForm, existing: Json | undefined): Json[] | Failure {
  const rows =
    form.optionRows ?? matchOptions(splitList(form.options), objects(existing?.["options"]));
  if (rows.length < 2 || rows.length > 20)
    return fail(
      form.optionRows ? "Add 2 to 20 options." : "List 2 to 20 options separated by commas.",
    );
  const options: Json[] = [];
  for (const row of rows) {
    const label = plain(row.label, "each option", ANSWER_LENGTH);
    if (failed(label)) return label;
    options.push({ key: row.key || slug(label), label });
  }
  const keys = options.map((option) => str(option["key"]));
  if (keys.some((key) => !KEY_RE.test(key)) || new Set(keys).size !== keys.length)
    return fail("Give each option distinct letters or numbers.");
  return options;
}

export function answerName(entry: Json | undefined, key: unknown) {
  if (key === OTHER_OPTION_KEY && entry && allowsOther(entry))
    return str(entry["otherLabel"]) || "Other";
  return (
    str(objects(entry?.["options"]).find((option) => option["key"] === key)?.["label"]) ||
    "Unavailable answer"
  );
}

/** A follow-up whose parent answer is no longer offered. Dropping it silently would lose data. */
function orphanedFollowUp(entry: Json, existing: Json | undefined): Failure | null {
  const parents = new Set(objects(entry["options"]).map((option) => option["key"]));
  if (allowsOther(entry)) parents.add(OTHER_OPTION_KEY);
  const orphan = objects(entry["followUpQuestions"]).find(
    (followUp) => !parents.has(followUp["parentOptionKey"]),
  );
  return orphan
    ? fail(
        `A follow-up question depends on the answer “${answerName(existing, orphan["parentOptionKey"])}”. Keep that option or remove the follow-up in Source JSON first.`,
      )
    : null;
}

/** Saves the typed limit, or checks the one `entry` keeps when the form does not show it. */
function limitSelections(entry: Json, typed: string | undefined): Failure | null {
  if (entry["questionType"] !== "multi_response") return null;
  const selectable = selectableCount(entry);
  if (typed?.trim()) {
    if (!selectable)
      return fail(
        "Archway Commerce cannot show any of these options. Use labels without links and option keys of up to 64 characters.",
      );
    const maxSelections = wholeNumber(typed, "max selections", 1, selectable);
    if (failed(maxSelections)) return maxSelections;
    entry["maxSelections"] = maxSelections;
    return null;
  }
  const kept = entry["maxSelections"];
  return typeof kept === "number" && kept > selectable
    ? fail(
        `Max selections is ${kept}, which exceeds the ${selectable} available choices. Keep more options or update max selections in the Surveys editor.`,
      )
    : null;
}

/** `existing` with only the settings the form carries changed. */
function patchSurvey(existing: Json | undefined, form: SurveyForm): BuiltEntry {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const prompt = plain(form.prompt, "a prompt", 200);
  if (failed(prompt)) return prompt;
  const entry: Json = { ...existing, key: form.key, prompt, questionType: form.questionType };
  if (typeof form.enabled === "boolean") entry["enabled"] = form.enabled;
  if (form.slot && (!existing || form.slot !== (existing["slot"] ?? DEFAULT_SLOT)))
    entry["slot"] = form.slot;
  for (const field of ["allowOther", "randomizeOptions", "skipReturningCustomers"] as const) {
    const value = form[field];
    // These default to on, so a saved survey that omits one only gains it when it is turned off.
    if (typeof value === "boolean" && (!existing || value !== (existing[field] ?? true)))
      entry[field] = value;
  }
  if (isChoice(form.questionType)) {
    const options = surveyOptions(form, existing);
    if (failed(options)) return options;
    entry["options"] = options;
    if (hasReservedOption(entry))
      return fail(
        "The key 'other' is reserved when Allow Other is enabled. Use Allow Other for a write-in option, or turn it off first.",
      );
  } else if (form.questionType !== existing?.["questionType"]) delete entry["options"];
  // Only checked while the form shows it. A hidden label keeps its saved value.
  if (allowsOther(entry) && form.otherLabel !== undefined) {
    if (form.otherLabel.trim()) {
      const otherLabel = plain(form.otherLabel, "the Other label", 60);
      if (failed(otherLabel)) return otherLabel;
      entry["otherLabel"] = otherLabel;
    } else delete entry["otherLabel"];
  }
  // The schema only accepts maxSelections on multiple choice questions.
  if (form.questionType !== "multi_response" || form.maxSelections?.trim() === "")
    delete entry["maxSelections"];
  const selectionLimit = limitSelections(entry, form.maxSelections);
  if (selectionLimit) return selectionLimit;
  const orphan = orphanedFollowUp(entry, existing);
  if (orphan) return orphan;
  if (form.couponCode.trim()) {
    const couponCode = plain(form.couponCode, "the coupon code", 64);
    if (failed(couponCode)) return couponCode;
    const saved = existing?.["incentive"];
    const incentive: Json = { ...(isObject(saved) ? saved : {}), couponCode };
    if (form.incentiveLabel?.trim()) {
      const label = plain(form.incentiveLabel, "the incentive label", 160);
      if (failed(label)) return label;
      incentive["label"] = label;
    } else if (form.incentiveLabel !== undefined) delete incentive["label"];
    entry["incentive"] = incentive;
  } else delete entry["incentive"];
  return { ok: true, entry };
}

/**
 * The survey the form describes, patched onto `existing` so fields it does not show survive. Unlike
 * `buildSurvey`, a new entry names its placement and status, which the draft store needs.
 */
export function buildSurveyEntry(existing: Json | undefined, form: SurveyForm): BuiltEntry {
  const built = patchSurvey(existing, form);
  if (!built.ok) return built;
  const { entry } = built;
  entry["slot"] ??= DEFAULT_SLOT;
  entry["enabled"] ??= true;
  // Spelling out the default type would show up as a change the merchant never made.
  if (existing && existing["questionType"] === undefined && form.questionType === "single_choice")
    delete entry["questionType"];
  return built;
}

export function buildSurvey(profile: Json, form: SurveyForm): Built {
  // The guided builder does not show the selection limit, so the saved one is checked, not the form's copy.
  const { maxSelections: _limit, ...shown } = form;
  const built = patchSurvey(findEntry(profile, "surveys", form.key), shown);
  return built.ok ? { ok: true, profile: upsert(profile, "surveys", built.entry) } : built;
}

export function surveyFormFromEntry(entry: Json): SurveyForm {
  const optionRows = objects(entry["options"]).map((option) => ({
    key: str(option["key"]),
    label: str(option["label"]),
  }));
  const incentive = isObject(entry["incentive"]) ? entry["incentive"] : {};
  return {
    key: str(entry["key"]),
    enabled: entry["enabled"] !== false,
    prompt: str(entry["prompt"]),
    questionType:
      questionTypes.find(([type]) => type === entry["questionType"])?.[0] ?? "single_choice",
    options: optionRows.map(({ label }) => label).join(", "),
    optionRows,
    couponCode: str(incentive["couponCode"]),
    slot: surveySlots.find(([slot]) => slot === entry["slot"])?.[0] ?? DEFAULT_SLOT,
    allowOther: entry["allowOther"] !== false,
    otherLabel: str(entry["otherLabel"]),
    randomizeOptions: entry["randomizeOptions"] !== false,
    skipReturningCustomers: entry["skipReturningCustomers"] !== false,
    maxSelections: numeric(entry["maxSelections"]),
    incentiveLabel: str(incentive["label"]),
  };
}

/** A disabled copy under a free key. */
export function duplicateSurvey(entry: Json, taken: readonly string[]): Json {
  return {
    ...structuredClone(entry),
    key: uniqueKey(str(entry["key"]).slice(0, 123) + "-copy", taken),
    enabled: false,
  };
}

/** Settings of a saved survey that the survey form keeps but does not show. */
export function surveyAdvancedSettings(entry: Json): readonly string[] {
  const incentive = entry["incentive"];
  const listed = (
    [
      ["followUpQuestions", "follow-up questions"],
      ["targetCountries", "target countries"],
      ["targetProductIds", "target products"],
      ["excludeOrderTags", "excluded order tags"],
    ] as const
  ).flatMap(([field, label]) => (entries(entry, field).length ? [label] : []));
  const custom =
    (entry["metafieldNamespace"] ?? "archway_convert") !== "archway_convert" ||
    (entry["metafieldKey"] ?? "attribution_source") !== "attribution_source";
  return [
    ...listed,
    ...(custom ? ["custom metafield target"] : []),
    ...(isObject(incentive) && incentive["autoApply"] === true ? ["auto-apply coupon"] : []),
  ];
}
