import type { ProfileSurvey } from "@archwayai/convert-config";
import { SurveySchema } from "@archwayai/convert-config/schema";
import type { Json } from "../config/promo-builder";
import { namedOptions, OTHER_KEY } from "../config/survey-builder";

export const editHref = (key: string) => `/surveys?edit=${encodeURIComponent(key)}`;

/** The first candidate that is a complete survey, with every setting it leaves out filled in. */
export function readSurvey(...candidates: readonly (Json | undefined)[]): ProfileSurvey | null {
  for (const candidate of candidates) {
    const parsed = SurveySchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

/**
 * The answers Commerce lists for a choice survey, by the rule of `toCommerceSurveyCard` in the API.
 * An option saved under the write-in key only lends its label to a write-in choice without one.
 */
export function deliveredAnswers({
  options,
  allowOther,
  otherLabel,
  maxSelections,
}: ProfileSurvey) {
  const named = namedOptions(options, allowOther);
  const saved = options.find(({ key }) => key === OTHER_KEY)?.label;
  return {
    named,
    otherLabel: allowOther ? (otherLabel ?? saved ?? "Other") : undefined,
    maxSelections: maxSelections && Math.min(maxSelections, named.length + (allowOther ? 1 : 0)),
    /** Commerce drops a survey with fewer than two named options. */
    isDelivered: named.length >= 2,
  };
}
