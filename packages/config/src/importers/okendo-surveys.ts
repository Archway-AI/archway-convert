import { z } from "zod";
import { SurveySchema as ConvertSurveySchema } from "../schema.ts";
import {
  auditRawExport,
  countryList,
  finishImport,
  ImportContext,
  ImportInputError,
  inputIssues,
  keepValid,
  safeLabel,
  type BlockInput,
  type ImportMigrationResult,
  type ImportOptions,
  type SurveyInput,
} from "./core.ts";

const Id = z.union([z.string().min(1), z.number().int()]).transform(String);

const QuestionSchema = z.looseObject({
  id: Id,
  type: z.string(),
  title: z.string(),
  options: z.array(z.looseObject({ id: Id, label: z.string() })).default([]),
  randomizeOptions: z.boolean().optional(),
  allowOther: z.boolean().optional(),
  otherLabel: z.string().optional(),
  maxSelections: z.number().int().optional(),
  branching: z.array(z.looseObject({ whenOptionId: Id, questionId: Id })).default([]),
});

const SurveySchema = z.looseObject({
  id: Id,
  name: z.string().optional(),
  status: z.string().optional(),
  trigger: z.looseObject({ type: z.string() }),
  questions: z.array(QuestionSchema).min(1),
  incentive: z
    .looseObject({
      type: z.string().optional(),
      code: z.string().optional(),
      label: z.string().optional(),
      autoApply: z.boolean().optional(),
    })
    .optional(),
  targeting: z
    .looseObject({
      productIds: z.array(Id).optional(),
      countries: z.array(z.string()).optional(),
      excludeReturningCustomers: z.boolean().optional(),
      excludeOrderTags: z.array(z.string()).optional(),
    })
    .optional(),
});

const OkendoExportSchema = z.looseObject({
  surveys: z.array(SurveySchema).default([]),
  quizzes: z.array(z.unknown()).optional(),
});

type OkendoSurvey = z.output<typeof SurveySchema>;
type OkendoQuestion = z.output<typeof QuestionSchema>;

const QUESTION_TYPES = {
  single_choice: "single_choice",
  hdyhau: "single_choice",
  multiple_choice: "multi_response",
  multi_select: "multi_response",
  nps: "nps",
  text: "open_ended",
  open_ended: "open_ended",
  date: "date",
} as const;
type QuestionType = (typeof QUESTION_TYPES)[keyof typeof QUESTION_TYPES];

const TRIGGER_SLOTS = {
  post_purchase: { slot: "thank_you_after_details", surface: "thank_you" },
  thank_you: { slot: "thank_you_after_details", surface: "thank_you" },
  order_status: { slot: "order_status_after_details", surface: "order_status" },
} as const;

const HDYHAU_PROMPT = /how did you (?:hear|find|learn)/i;

/** Maps an Okendo Surveys export to Convert surveys and survey cards plus a migration gap report. */
export function importOkendoSurveysExport(
  raw: unknown,
  options: ImportOptions = {},
): ImportMigrationResult {
  const parsed = OkendoExportSchema.safeParse(raw);
  if (!parsed.success) throw new ImportInputError("okendo-surveys", inputIssues(parsed.error));
  const ctx = new ImportContext("okendo-surveys", "okendo");
  auditRawExport(ctx, raw);
  const state = { attributionTaken: false, count: 0 };

  const surveys: SurveyInput[] = [];
  const blocks: BlockInput[] = [];
  parsed.data.surveys.forEach((survey, i) => {
    const path = `$.surveys[${i}]`;
    const placement = TRIGGER_SLOTS[survey.trigger.type as keyof typeof TRIGGER_SLOTS];
    if (!placement) {
      ctx.unmapped(
        `Okendo ${safeLabel(survey.trigger.type)} survey trigger`,
        `${path}.trigger`,
        "Convert surveys run on the thank-you and order status pages only",
      );
      return;
    }
    for (const mapped of mapSurvey(ctx, survey, path, placement.slot, state)) {
      if (!keepValid(ctx, ConvertSurveySchema, mapped, path)) continue;
      surveys.push(mapped);
      blocks.push({
        key: ctx.key("block", mapped.key, "card"),
        blockType: "survey_card",
        surface: placement.surface,
        slot: placement.slot,
        displayOrder: blocks.length,
        enabled: mapped.enabled ?? true,
        surveyKey: mapped.key,
      });
    }
  });

  if (parsed.data.quizzes && parsed.data.quizzes.length > 0) {
    ctx.unmapped("Okendo Quizzes", "$.quizzes", "Convert has no product-quiz flow");
  }

  return finishImport(ctx, { rulesets: [], blocks, surveys, promoPlacements: [] }, options);
}

/**
 * Convert surveys hold one question plus follow-ups keyed by a parent option. Each top-level Okendo question becomes
 * one survey; a question reached only through branching becomes the follow-up of the option that leads to it.
 */
function mapSurvey(
  ctx: ImportContext,
  survey: OkendoSurvey,
  path: string,
  slot: SurveyInput["slot"],
  state: { attributionTaken: boolean; count: number },
): SurveyInput[] {
  const byId = new Map(survey.questions.map((q, i) => [q.id, { q, i }]));
  const branchTargets = new Set(
    survey.questions.flatMap((q) => q.branching.map((b) => b.questionId)),
  );
  const shared = sharedFields(ctx, survey, path);
  const out: SurveyInput[] = [];

  survey.questions.forEach((question, qi) => {
    if (branchTargets.has(question.id)) return;
    const qPath = `${path}.questions[${qi}]`;
    const type = questionType(ctx, question, qPath);
    if (!type) return;
    const optionKeys = new Map<string, string>();
    const options = choiceOptions(ctx, question, qPath, optionKeys);
    const isChoice = type === "single_choice" || type === "multi_response";
    if (isChoice && options.length < 2) {
      ctx.warn("dropped", qPath, "Choice question needs at least two options");
      return;
    }
    const key = ctx.key(
      "survey",
      survey.name ?? survey.id,
      survey.questions.length > 1 ? question.id : "",
    );
    const attribution = !state.attributionTaken && HDYHAU_PROMPT.test(question.title);
    state.attributionTaken ||= attribution;
    state.count += 1;
    const followUpQuestions = isChoice
      ? followUps(ctx, question, qPath, path, optionKeys, byId)
      : [];
    if (!isChoice && question.branching.length > 0) {
      ctx.warn("dropped", `${qPath}.branching`, "Only choice questions can branch in Convert");
    }
    const otherLabel = ctx.text(question.otherLabel, `${qPath}.otherLabel`, 60);
    out.push({
      ...shared,
      key,
      slot,
      prompt: ctx.text(question.title, `${qPath}.title`, 200, "Tell us about your purchase"),
      questionType: type,
      options,
      ...(type === "multi_response" && question.maxSelections !== undefined
        ? { maxSelections: Math.min(Math.max(question.maxSelections, 1), 20) }
        : {}),
      randomizeOptions: isChoice && (question.randomizeOptions ?? false),
      allowOther: isChoice && (question.allowOther ?? false),
      ...(isChoice && question.allowOther && otherLabel ? { otherLabel } : {}),
      ...(followUpQuestions.length > 0 ? { followUpQuestions } : {}),
      metafieldNamespace: "archway_convert",
      metafieldKey: attribution ? "attribution_source" : `okendo_survey_${state.count}`,
    });
  });
  return out;
}

function sharedFields(ctx: ImportContext, survey: OkendoSurvey, path: string) {
  const t = survey.targeting;
  const countries = countryList(t?.countries);
  const incentive = survey.incentive;
  let mappedIncentive: SurveyInput["incentive"];
  if (incentive && (incentive.type ?? "coupon") === "coupon") {
    const couponCode = ctx.text(incentive.code, `${path}.incentive.code`, 64);
    const incentiveLabel = ctx.text(incentive.label, `${path}.incentive.label`, 160);
    if (couponCode && couponCode !== "[redacted]") {
      mappedIncentive = {
        couponCode,
        ...(incentiveLabel ? { label: incentiveLabel } : {}),
        ...(incentive.autoApply !== undefined ? { autoApply: incentive.autoApply } : {}),
      };
    } else {
      ctx.warn("dropped", `${path}.incentive`, "Coupon incentive has no usable code");
    }
  } else if (incentive) {
    ctx.unmapped(
      `Okendo ${safeLabel(incentive.type ?? "")} incentive`,
      `${path}.incentive`,
      "Convert survey incentives are coupon codes only",
    );
  }
  const tags = (t?.excludeOrderTags ?? [])
    .map((tag) => tag.trim())
    .filter((tag) => tag && tag.length <= 64);
  return {
    enabled: (survey.status ?? "active") === "active",
    skipReturningCustomers: t?.excludeReturningCustomers ?? false,
    ...(mappedIncentive ? { incentive: mappedIncentive } : {}),
    ...(t?.productIds?.length ? { targetProductIds: t.productIds.slice(0, 200) } : {}),
    ...(countries ? { targetCountries: countries } : {}),
    ...(tags.length > 0 ? { excludeOrderTags: tags.slice(0, 50) } : {}),
  };
}

function questionType(
  ctx: ImportContext,
  question: OkendoQuestion,
  path: string,
): QuestionType | undefined {
  const type = QUESTION_TYPES[question.type as keyof typeof QUESTION_TYPES];
  if (!type) {
    ctx.unmapped(`Okendo ${safeLabel(question.type)} question`, path, "no Convert question type");
  }
  return type;
}

function choiceOptions(
  ctx: ImportContext,
  question: OkendoQuestion,
  path: string,
  keys: Map<string, string>,
) {
  const local = new ImportContext("okendo-surveys", "opt");
  const options = question.options.map((option, oi) => {
    const optionLabel = ctx.text(
      option.label,
      `${path}.options[${oi}].label`,
      80,
      `Option ${oi + 1}`,
    );
    const key = local.key("option", optionLabel).replace(/^opt-/, "");
    keys.set(option.id, key);
    return { key, label: optionLabel };
  });
  if (options.length > 20) {
    ctx.warn("dropped", `${path}.options`, `Kept the first 20 of ${options.length} options`);
  }
  return options.slice(0, 20);
}

function followUps(
  ctx: ImportContext,
  question: OkendoQuestion,
  path: string,
  surveyPath: string,
  optionKeys: ReadonlyMap<string, string>,
  byId: ReadonlyMap<string, { q: OkendoQuestion; i: number }>,
): NonNullable<SurveyInput["followUpQuestions"]> {
  const seenParents = new Set<string>();
  return question.branching.flatMap((branch, bi) => {
    const at = `${path}.branching[${bi}]`;
    const parentOptionKey = optionKeys.get(branch.whenOptionId);
    const target = byId.get(branch.questionId);
    if (!parentOptionKey || !target || seenParents.has(parentOptionKey)) {
      ctx.warn(
        "dropped",
        at,
        "Branch needs a known option, a known question and one branch per option",
      );
      return [];
    }
    seenParents.add(parentOptionKey);
    const { q, i } = target;
    const qPath = `${surveyPath}.questions[${i}]`;
    const type = QUESTION_TYPES[q.type as keyof typeof QUESTION_TYPES];
    if (q.branching.length > 0) {
      ctx.warn("dropped", `${qPath}.branching`, "Convert follow-ups cannot branch again");
    }
    if (type === "nps" || type === "date" || type === "multi_response" || !type) {
      ctx.warn("approximated", qPath, "Follow-up becomes a single-choice or free-text question");
    }
    const options =
      type === "single_choice" || type === "multi_response"
        ? choiceOptions(ctx, q, qPath, new Map())
        : [];
    const allowFreeText = options.length === 0 || (q.allowOther ?? false);
    return [
      {
        parentOptionKey,
        prompt: ctx.text(q.title, `${qPath}.title`, 200, "Tell us more"),
        ...(options.length > 0 ? { options } : {}),
        allowFreeText,
      },
    ];
  });
}
