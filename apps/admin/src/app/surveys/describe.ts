import type { ProfileSurvey } from "@archwayai/convert-config";
import { SurveySchema } from "@archwayai/convert-config/schema";
import {
  COMMERCE_SURVEY_PROMPT_LIMIT,
  isCommerceSurveyIdentifier,
  resolveCommerceSurveyChoiceOptions,
  toCommerceSurveyText,
} from "@archwayai/convert-config/survey-delivery";
import type { Json } from "../config/promo-builder";
import { isChoice, questionTypeOf } from "../config/survey-builder";

export const editHref = (key: string) => `/surveys?edit=${encodeURIComponent(key)}`;

/** The first candidate that is a complete survey, with every setting it leaves out filled in. */
export function readSurvey(...candidates: readonly (Json | undefined)[]): ProfileSurvey | null {
  for (const candidate of candidates) {
    const parsed = SurveySchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

/** The answers Commerce lists for a choice survey. */
export function deliveredAnswers(survey: ProfileSurvey) {
  const { options, allowOther, otherLabel, maxSelections } = survey;
  const choices = resolveCommerceSurveyChoiceOptions(options, allowOther, otherLabel);
  return {
    ...choices,
    otherLabel: allowOther ? (choices.otherLabel ?? "Other") : undefined,
    maxSelections: maxSelections && Math.min(maxSelections, choices.selectableCount),
  };
}

/** What Commerce would refuse in a survey: reasons to skip all of it, and options it leaves out. */
export function deliveryProblems(survey: ProfileSurvey) {
  const choices = isChoice(questionTypeOf(survey)) ? deliveredAnswers(survey) : null;
  return {
    blockers: [
      ...(isCommerceSurveyIdentifier(survey.key)
        ? []
        : ["Its key is longer than 64 characters or is a reserved word."]),
      ...(toCommerceSurveyText(survey.prompt, COMMERCE_SURVEY_PROMPT_LIMIT) === undefined
        ? ["Its prompt contains a link or characters that Commerce does not accept."]
        : []),
      ...(choices?.deliverable === false
        ? ["It needs at least 2 named options that Commerce accepts, besides Other."]
        : []),
    ],
    skippedLabels: choices?.droppedOptions.map(({ label }) => label) ?? [],
  };
}
