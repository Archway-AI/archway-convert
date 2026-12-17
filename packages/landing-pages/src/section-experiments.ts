import type { BucketAssignment, EvaluationContext } from "@archwayai/convert-rules-engine";

export type MessageMatchContext = Pick<EvaluationContext, "utm" | "countryCode">;

function plainText(text: string): string {
  return text.replace(/[<>\p{Cc}\p{Cf}\u2028\u2029]/gu, "");
}

/** Render as a text node. Never compile the result as MDX or use it as a URL. */
export function interpolateMessageMatch(template: string, context: MessageMatchContext): string {
  const values = {
    "utm.campaign": context.utm?.utm_campaign,
    "utm.term": context.utm?.utm_term,
    "geo.country": context.countryCode,
  };
  const copy = template.replace(
    /\{\{\s*(utm\.campaign|utm\.term|geo\.country)\s*\|([^{}]*)\}\}/g,
    (_, field: keyof typeof values, fallback: string) =>
      plainText(values[field] ?? "").trim() || plainText(fallback).trim(),
  );
  return Array.from(plainText(copy)).slice(0, 200).join("");
}

export interface SectionVariantBinding {
  readonly cmsBlockRef: string;
  /** Plain-text copy and scalar presentation options for the named CMS block. */
  readonly propsOverrides?: Readonly<Record<string, string | boolean | number>> | undefined;
  readonly hidden?: boolean | undefined;
}

export interface SectionExperimentPage {
  readonly sectionVariants: Readonly<
    Record<string, Readonly<Record<string, SectionVariantBinding>>>
  >;
}

export type SectionAssignments = Readonly<Record<string, string | BucketAssignment>>;
export type ResolvedSectionVariant = SectionVariantBinding & { readonly variantKey: string };

/** Only assigned treatments override base sections. Keys in both maps are section keys. */
export function resolveSectionVariants(
  page: SectionExperimentPage,
  context: MessageMatchContext,
  assignments: SectionAssignments,
): Readonly<Record<string, ResolvedSectionVariant>> {
  const resolved = new Map<string, ResolvedSectionVariant>();
  for (const [sectionKey, assignment] of Object.entries(assignments)) {
    const variants = page.sectionVariants[sectionKey];
    if (!Object.hasOwn(page.sectionVariants, sectionKey) || !variants) {
      throw new Error(`Unknown section ${sectionKey}`);
    }
    if (typeof assignment !== "string" && (!assignment.assigned || assignment.isHoldout)) continue;
    const variantKey = typeof assignment === "string" ? assignment : assignment.variantKey;
    const binding = variants[variantKey];
    if (!Object.hasOwn(variants, variantKey) || !binding) {
      throw new Error(`Unknown variant for section ${sectionKey}`);
    }
    const { propsOverrides, ...block } = binding;
    resolved.set(sectionKey, {
      ...block,
      variantKey,
      ...(propsOverrides && {
        propsOverrides: Object.fromEntries(
          Object.entries(propsOverrides).map(
            ([name, value]) =>
              [
                name,
                typeof value === "string" ? interpolateMessageMatch(value, context) : value,
              ] as const,
          ),
        ),
      }),
    });
  }
  return Object.fromEntries(resolved);
}
