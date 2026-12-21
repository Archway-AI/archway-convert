import type { ProfileSurvey } from "@archwayai/convert-config";
import { SurveySchema } from "@archwayai/convert-config/schema";
import type { Json } from "../config/promo-builder";

export const editHref = (key: string) => `/surveys?edit=${encodeURIComponent(key)}`;

/** The first candidate that is a complete survey, with every setting it leaves out filled in. */
export function readSurvey(...candidates: readonly (Json | undefined)[]): ProfileSurvey | null {
  for (const candidate of candidates) {
    const parsed = SurveySchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}
