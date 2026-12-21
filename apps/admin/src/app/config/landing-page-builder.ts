import { LandingPageSchema } from "@archwayai/convert-config/schema";
import {
  fail,
  failed,
  isObject,
  KEY_RE,
  list,
  objects,
  plain,
  splitList,
  str,
  uniqueKey,
  type BuiltEntry,
  type Failure,
  type Json,
} from "./promo-builder";
import { applyText, keyOf, RULESET_RULE, text, type TextRule } from "./text-rules";

const PAGE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTENT_REF_RE =
  /^(?:(?:cms|mdx):\/\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const MAX_SLUG = 128;

export interface OfferBindingRow {
  readonly slotKey: string;
  readonly variantId: string;
  readonly badge: string;
  /** The slot key when it was saved, so renaming a slot keeps its other settings. */
  readonly savedKey?: string;
}

/** List settings are comma separated. */
export interface LandingPageForm {
  readonly key: string;
  readonly enabled: boolean;
  readonly title: string;
  readonly slug: string;
  readonly cmsDocumentRef: string;
  readonly mdxBlocksRef: string;
  readonly rulesetKey: string;
  readonly experimentKey: string;
  readonly offerBindings: readonly OfferBindingRow[];
  readonly utmSources: string;
  readonly utmCampaigns: string;
  readonly countries: string;
  readonly customerTags: string;
}

export const landingPageDefaults: LandingPageForm = {
  key: "new-landing-page",
  enabled: false,
  title: "New collection",
  slug: "new-collection",
  cmsDocumentRef: "collections/new-collection",
  mdxBlocksRef: "",
  rulesetKey: "",
  experimentKey: "",
  offerBindings: [{ slotKey: "featured", variantId: "", badge: "" }],
  utmSources: "",
  utmCampaigns: "",
  countries: "",
  customerTags: "",
};

/** Whether landing pages can be merged in: a missing list is fine, any other value is not. */
export const hasLandingPageList = (profile: Json) =>
  profile["landingPages"] === undefined || Array.isArray(profile["landingPages"]);

function pagePath(value: string): string | Failure {
  const slug = value.trim();
  return slug.length <= MAX_SLUG && PAGE_SLUG_RE.test(slug)
    ? slug
    : fail(
        `Use a page path of lowercase letters, numbers and single hyphens, up to ${MAX_SLUG} characters.`,
      );
}

const contentRef = (label: string) => (value: string) => {
  const ref = value.trim();
  return ref.length <= 256 && CONTENT_REF_RE.test(ref)
    ? ref
    : fail(`Enter ${label} as a path such as collections/studio, up to 256 characters.`);
};

const pageRules: readonly TextRule<LandingPageForm>[] = [
  { field: "title", read: text("a title", 160) },
  { field: "slug", read: pagePath },
  { field: "cmsDocumentRef", read: contentRef("the CMS document") },
  { field: "mdxBlocksRef", optional: true, read: contentRef("the MDX blocks") },
  RULESET_RULE,
  {
    field: "experimentKey",
    optional: true,
    read: keyOf("Choose an experiment from the list."),
  },
];

const items = (label: string) => (value: string) => {
  const values = splitList(value);
  return values.map((item) => plain(item, label, 512)).find(failed) ?? values;
};
function countryCodes(value: string): string[] | Failure {
  const codes = splitList(value).map((code) => code.toUpperCase());
  return codes.every((code) => /^[A-Z]{2}$/.test(code))
    ? codes
    : fail("Use 2-letter country codes such as US, CA.");
}
const targetingRules: readonly TextRule<LandingPageForm>[] = [
  { field: "utmSources", optional: true, read: items("each UTM source") },
  { field: "utmCampaigns", optional: true, read: items("each UTM campaign") },
  { field: "countries", optional: true, read: countryCodes },
  { field: "customerTags", optional: true, read: items("each customer tag") },
];

/** Whether a saved targeting list has a value that the comma separated text would split. */
export const hasCommaValue = (
  existing: Json | undefined,
  field: "utmSources" | "utmCampaigns" | "customerTags",
) => {
  const targeting = existing?.["targeting"];
  return (
    isObject(targeting) &&
    list(targeting[field]).some((value) => typeof value === "string" && value.includes(","))
  );
};

const slotRules: readonly TextRule<OfferBindingRow>[] = [
  {
    field: "slotKey",
    read: keyOf("Use slot keys of lowercase letters, numbers, hyphens or underscores."),
  },
  { field: "variantId", read: text("a variant ID for each offer slot", 512) },
  { field: "badge", optional: true, read: text("each badge", 60) },
];

function buildBindings(
  form: LandingPageForm,
  existing: Json | undefined,
  initial: LandingPageForm | undefined,
): Json[] | Failure {
  const saved = objects(existing?.["offerBindings"]);
  const bindings: Json[] = [];
  for (const row of form.offerBindings) {
    const matches = ({ slotKey }: { readonly slotKey?: unknown }) => slotKey === row.savedKey;
    const before = row.savedKey === undefined ? undefined : saved.find(matches);
    const binding: Json = { ...before };
    const problem = applyText(
      binding,
      slotRules,
      row,
      before && initial?.offerBindings.find(matches),
    );
    if (problem) return problem;
    bindings.push(binding);
  }
  const keys = bindings.map((binding) => str(binding["slotKey"]));
  const repeated = keys.find((key, index) => keys.indexOf(key) !== index);
  return repeated === undefined
    ? bindings
    : fail(`Offer slot ${repeated} is listed twice. Give each slot its own key.`);
}

/** The page the form describes, patched onto `existing` so settings it does not show survive. */
export function buildLandingPageEntry(
  existing: Json | undefined,
  form: LandingPageForm,
): BuiltEntry {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const initial = existing && landingPageFormFromEntry(existing);
  const entry: Json = { ...existing, key: form.key, enabled: form.enabled };
  const pageProblem = applyText(entry, pageRules, form, initial);
  if (pageProblem) return pageProblem;

  const offerBindings = buildBindings(form, existing, initial);
  if (failed(offerBindings)) return offerBindings;
  if (offerBindings.length || !existing || existing["offerBindings"] !== undefined)
    entry["offerBindings"] = offerBindings;

  const saved = existing?.["targeting"];
  const targeting: Json = isObject(saved) ? { ...saved } : {};
  // Text cannot carry these lists, so they stay as saved whatever the form says.
  const editable = targetingRules.filter(
    ({ field }) => !commaLists.some(([name]) => name === field && hasCommaValue(existing, name)),
  );
  const targetingProblem = applyText(targeting, editable, form, initial);
  if (targetingProblem) return targetingProblem;
  if (Object.keys(targeting).length || !existing || saved !== undefined)
    entry["targeting"] = targeting;

  const checked = LandingPageSchema.safeParse(entry);
  return checked.success
    ? { ok: true, entry }
    : fail(checked.error.issues[0]?.message ?? "Check the landing page settings.");
}

/** The saved values of a page. Settings it does not have are blank, never the create defaults. */
export function landingPageFormFromEntry(entry: Json): LandingPageForm {
  const targeting = isObject(entry["targeting"]) ? entry["targeting"] : {};
  const joined = (field: string) => list(targeting[field]).join(", ");
  return {
    key: str(entry["key"]),
    // The schema treats a page without a status as a draft.
    enabled: entry["enabled"] === true,
    title: str(entry["title"]),
    slug: str(entry["slug"]),
    cmsDocumentRef: str(entry["cmsDocumentRef"]),
    mdxBlocksRef: str(entry["mdxBlocksRef"]),
    rulesetKey: str(entry["rulesetKey"]),
    experimentKey: str(entry["experimentKey"]),
    offerBindings: objects(entry["offerBindings"]).map((binding) => ({
      slotKey: str(binding["slotKey"]),
      variantId: str(binding["variantId"]),
      badge: str(binding["badge"]),
      savedKey: str(binding["slotKey"]),
    })),
    utmSources: joined("utmSources"),
    utmCampaigns: joined("utmCampaigns"),
    countries: joined("countries"),
    customerTags: joined("customerTags"),
  };
}

/** A free page path: `baseSlug`, or `baseSlug-2`, `baseSlug-3` and so on when it is taken. */
export function uniqueSlug(baseSlug: string, takenSlugs: readonly string[]): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    // Cutting a long path can leave a hyphen at its end, which a page path cannot have.
    const candidate = baseSlug.slice(0, MAX_SLUG - suffix.length).replace(/-+$/, "") + suffix;
    if (!takenSlugs.includes(candidate)) return candidate;
  }
}

/** A draft copy under a free key and path, without the experiment so it cannot join a live test. */
export function duplicateLandingPage(
  entry: Json,
  takenKeys: readonly string[],
  takenSlugs: readonly string[],
): Json {
  const { experimentKey: _experiment, ...copy } = structuredClone(entry);
  return {
    ...copy,
    key: uniqueKey(str(entry["key"]).slice(0, 123) + "-copy", takenKeys),
    slug: uniqueSlug(str(entry["slug"]).slice(0, 123).replace(/-+$/, "") + "-copy", takenSlugs),
    enabled: false,
  };
}

const commaLists = [
  ["utmSources", "UTM sources"],
  ["utmCampaigns", "UTM campaigns"],
  ["customerTags", "customer tags"],
] as const;

/** Settings of a saved page that the landing page form keeps but does not show. */
export function landingPageAdvancedSettings(entry: Json): readonly string[] {
  const bindings = objects(entry["offerBindings"]);
  const inSlots = (field: string) =>
    bindings.filter((binding) => {
      const value = binding[field];
      return Array.isArray(value) ? value.length > 0 : value !== undefined;
    });
  return [
    ...(entry["attributeBinding"] === undefined ? [] : ["line attribute rules"]),
    ...(entry["flowBindings"] === undefined ? [] : ["configurator links"]),
    ...commaLists.flatMap(([field, label]) =>
      hasCommaValue(entry, field) ? [`${label} with commas`] : [],
    ),
    ...(
      [
        ["sellingPlanId", "selling plan"],
        ["customAttributes", "custom line attributes"],
        ["attributeBinding", "line attribute rules"],
        ["flowBindings", "configurator links"],
      ] as const
    ).flatMap(([field, label]) =>
      inSlots(field).map((binding) => `${label} for slot ${str(binding["slotKey"])}`),
    ),
  ];
}
