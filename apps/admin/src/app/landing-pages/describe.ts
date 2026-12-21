import type { ProfileLandingPage } from "@archwayai/convert-config";
import { LandingPageSchema } from "@archwayai/convert-config/schema";
import type { Json } from "../config/promo-builder";

export const landingPageEditHref = (key: string) =>
  `/landing-pages?edit=${encodeURIComponent(key)}`;

/** The first candidate that is a complete page, with every setting it leaves out filled in. */
export function readLandingPage(
  ...candidates: readonly (Json | undefined)[]
): ProfileLandingPage | null {
  for (const candidate of candidates) {
    const parsed = LandingPageSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}
