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

const RESERVED_PROP = /^(?:__proto__|constructor|prototype)$/;
const URL_PROPS = new Set(["href", "src", "url", "action", "formaction", "poster", "cite", "data"]);
const URL_PROP_SUFFIX = /(?:Href|Url|URL|Src)$/;
const TEMPLATE = /\{\{/;

/** Props that a host may render as a URL. Message-match values never reach them. */
export function isUrlProp(name: string): boolean {
  return URL_PROPS.has(name.toLowerCase()) || URL_PROP_SUFFIX.test(name);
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

/**
 * Interpolates UTM and geo values into plain-text props only. A URL-typed prop (`href`, `src`, `url`, `action`,
 * `formAction`, `poster`, `cite`, `data`, or any `*Href`, `*Url`, `*Src`) carrying a message-match template is
 * skipped, and other URL props pass through verbatim. Prototype keys throw.
 */
function resolveProps(
  props: Readonly<Record<string, string | boolean | number>>,
  context: MessageMatchContext,
): Record<string, string | boolean | number> {
  const out: Record<string, string | boolean | number> = {};
  for (const [name, value] of Object.entries(props)) {
    if (RESERVED_PROP.test(name)) throw new Error(`Reserved prop name ${name}`);
    if (typeof value !== "string") out[name] = value;
    else if (!isUrlProp(name)) out[name] = interpolateMessageMatch(value, context);
    else if (!TEMPLATE.test(value)) out[name] = value;
  }
  return out;
}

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
      ...(propsOverrides && { propsOverrides: resolveProps(propsOverrides, context) }),
    });
  }
  return Object.fromEntries(resolved);
}
