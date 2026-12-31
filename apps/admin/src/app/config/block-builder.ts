import {
  currencyDigits,
  currencyDigitsOrUndefined,
  formatMinorUnits,
  parseDecimalMoneyToMinorUnits,
} from "@archwayai/convert-config/currency";
import { BlockSchema, cartTransformBundlesHaveAmounts } from "@archwayai/convert-config/schema";
import { POST_PURCHASE_SLOT } from "../../slots";
import { applyText, keyOf, RULESET_RULE, text, whole, type TextRule } from "./text-rules";
import {
  fail,
  failed,
  isObject,
  KEY_RE,
  list,
  numeric,
  objects,
  plain,
  slug,
  splitList,
  str,
  uniqueKey,
  wholeNumber,
  type BuiltEntry,
  type Failure,
  type Json,
} from "./promo-builder";

export const blockSurfaces = [
  ["checkout", "Checkout"],
  ["thank_you", "Thank-you page"],
  ["order_status", "Order status page"],
  ["cart", "Smart Cart"],
  ["post_purchase", "Post-purchase"],
] as const;
export type BlockSurface = (typeof blockSurfaces)[number][0];

export const blockTypes = [
  ["upsell_offer", "Product offer"],
  ["callout_banner", "Callout banner"],
  ["survey_card", "Survey card"],
  ["control_holdout", "Comparison group"],
  ["smart_cart_progress_bar", "Smart Cart progress bar"],
  ["smart_cart_cross_sell", "Smart Cart suggestions"],
  ["smart_cart_addon", "Smart Cart add-on"],
  ["post_purchase_funnel", "Offers after payment"],
] as const;
export type BlockType = (typeof blockTypes)[number][0];

export const blockTones = [
  ["info", "Information"],
  ["success", "Success"],
  ["warning", "Warning"],
  ["neutral", "Neutral"],
] as const;

export const upsellModes = [
  ["new_checkout", "Start a new checkout"],
  ["one_click_order_amend", "Add to this order"],
] as const;
export type UpsellMode = (typeof upsellModes)[number][0];

export const rewardTypes = [
  ["free_shipping", "Free shipping"],
  ["free_gift", "Gift"],
  ["percent_discount", "Percent off"],
  ["fixed_discount", "Amount off"],
] as const;

type Labels<T extends string> = readonly (readonly [T, string])[];
/** The name of a known value, or the value itself in plain words. */
function labelFor(labels: Labels<string>, value: string) {
  const words = value.replaceAll("_", " ");
  return (
    labels.find(([known]) => known === value)?.[1] ?? words.charAt(0).toUpperCase() + words.slice(1)
  );
}
const known = <T extends string>(labels: Labels<T>, value: unknown, fallback: T): T =>
  labels.find(([option]) => option === value)?.[0] ?? fallback;

export const blockTypeLabel = (type: string) => labelFor(blockTypes, type);
export const blockSurfaceLabel = (surface: string) => labelFor(blockSurfaces, surface);
export const rewardTypeLabel = (reward: string) => labelFor(rewardTypes, reward);

/** The locations a type can appear in, with its default first. */
const surfacesByType: Readonly<Record<BlockType, readonly BlockSurface[]>> = {
  upsell_offer: ["checkout", "thank_you", "order_status"],
  callout_banner: ["order_status", "checkout", "thank_you"],
  survey_card: ["thank_you", "checkout", "order_status"],
  control_holdout: ["checkout", "thank_you", "order_status"],
  smart_cart_progress_bar: ["cart"],
  smart_cart_cross_sell: ["cart"],
  smart_cart_addon: ["cart"],
  post_purchase_funnel: ["post_purchase"],
};
export const surfacesForType = (blockType: BlockType) =>
  blockSurfaces.filter(([surface]) => surfacesByType[blockType].includes(surface));
export const defaultSurfaceForType = (blockType: BlockType): BlockSurface =>
  surfacesByType[blockType][0]!;

export const defaultSlots: Readonly<Record<BlockSurface, string>> = {
  checkout: "after_items",
  thank_you: "thank_you_after_details",
  order_status: "after_details",
  cart: "before_total",
  post_purchase: POST_PURCHASE_SLOT,
};
export const defaultSlotForType = (
  blockType: BlockType,
  surface: BlockSurface = defaultSurfaceForType(blockType),
) => defaultSlots[surface];

/** Whether blocks can be merged in: a missing list is fine, any other value must not be replaced. */
export const hasBlockList = (profile: Json) =>
  profile["blocks"] === undefined || Array.isArray(profile["blocks"]);

/* Offer settings shared with the guided builders on Configuration. */

export const OFFER_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "upsell_offer",
  "smart_cart_cross_sell",
  "smart_cart_addon",
]);

export function breakTiers(value: string): Json[] | Failure {
  const tiers: Json[] = [];
  for (const part of splitList(value)) {
    const [min = "", off = ""] = part.split(":").map((s) => s.trim());
    const minQuantity = wholeNumber(min, "each minimum quantity", 2, 2000);
    if (failed(minQuantity)) return minQuantity;
    const percentOff = wholeNumber(off, "each percent off", 1, 100);
    if (failed(percentOff)) return percentOff;
    const previous = tiers.at(-1)?.["minQuantity"];
    if (typeof previous === "number" && previous >= minQuantity)
      return fail("List tiers in ascending order of minimum quantity.");
    tiers.push({ minQuantity, percentOff });
  }
  return tiers.length ? tiers : fail("Add at least one tier, such as 2:10.");
}

/** True when the form can express every price and component of a saved bundle. */
export const isSimpleBundle = (bundle: Json) =>
  bundle["type"] === "lines_merge" &&
  bundle["fixedBundlePriceCents"] === undefined &&
  bundle["mixAndMatch"] === undefined &&
  list(bundle["components"]).every(
    (part) =>
      isObject(part) &&
      part["quantity"] === 1 &&
      Object.keys(part).every((field) => field === "variantId" || field === "quantity"),
  );

/** True when saved quantity breaks use fixed amounts, which the "2:10, 4:15" text cannot express. */
export const hasAdvancedBreaks = (entry: Json | undefined) =>
  objects(entry?.["quantityBreakTiers"]).some((tier) => tier["percentOff"] === undefined);

/** True when a block has bundles priced in an amount. */
export function hasBundleAmounts(entry: Json | undefined): boolean {
  if (entry?.["cartTransformBundles"] === undefined) return false;
  const parsed = BlockSchema.safeParse(entry);
  return (
    parsed.success &&
    "cartTransformBundles" in parsed.data &&
    cartTransformBundlesHaveAmounts(parsed.data.cartTransformBundles)
  );
}

/** Amounts without a currency, which `BlockSchema` accepts but publishing refuses. */
export const bundleCurrencyMissing = (entry: Json) =>
  entry["currencyCode"] === undefined && hasBundleAmounts(entry);

/* The form */

export interface ProgressBarTierRow {
  /** Major units, such as "50.00". */
  readonly threshold: string;
  readonly rewardType: (typeof rewardTypes)[number][0];
  readonly label: string;
  readonly completedLabel: string;
  readonly giftVariantId: string;
  readonly discountPercent: string;
  /** Major units, for a fixed discount. */
  readonly discountAmount: string;
  /** Where the tier was in the saved list, so editing it keeps its other settings. */
  readonly savedIndex?: number;
}

export interface FunnelStepRow {
  /** Permanent once saved, because other steps and reports refer to it. Absent on a new step. */
  readonly stepKey?: string;
  readonly heading: string;
  readonly subheading: string;
  readonly rulesetKey: string;
  readonly variantId: string;
  readonly discountPercent: string;
  readonly timerSeconds: string;
}

/** The settings of every block type. A type only reads the ones it has. */
export interface BlockForm {
  readonly key: string;
  readonly blockType: BlockType;
  readonly enabled: boolean;
  readonly surface: BlockSurface;
  readonly slot: string;
  readonly displayOrder: string;
  readonly rulesetKey: string;
  readonly heading: string;
  readonly ctaLabel: string;
  readonly mode: UpsellMode;
  readonly maxItems: string;
  /** Comma separated. */
  readonly variantIds: string;
  readonly experimentKey: string;
  /** Percent breaks such as "2:10, 4:15". Blank when the saved breaks use fixed amounts. */
  readonly quantityBreaks: string;
  readonly currencyCode: string;
  readonly tone: (typeof blockTones)[number][0];
  readonly title: string;
  readonly body: string;
  readonly surveyKey: string;
  readonly label: string;
  readonly tiers: readonly ProgressBarTierRow[];
  readonly showSubscriptionToggle: boolean;
  readonly description: string;
  readonly variantId: string;
  readonly defaultEnabled: boolean;
  readonly allowSubscriptionUpgrade: boolean;
  readonly steps: readonly FunnelStepRow[];
}

export const newTier: ProgressBarTierRow = {
  threshold: "",
  rewardType: "free_shipping",
  label: "",
  completedLabel: "",
  giftVariantId: "",
  discountPercent: "",
  discountAmount: "",
};
export const newStep: FunnelStepRow = {
  heading: "",
  subheading: "",
  rulesetKey: "",
  variantId: "",
  discountPercent: "",
  timerSeconds: "",
};
export const MAX_ROWS = 5;

export const blockDefaults: BlockForm = {
  key: "new-block",
  blockType: "upsell_offer",
  enabled: true,
  surface: "checkout",
  slot: "after_items",
  displayOrder: "0",
  rulesetKey: "",
  heading: "Complete the set",
  ctaLabel: "Add to order",
  mode: "new_checkout",
  maxItems: "3",
  variantIds: "",
  experimentKey: "",
  quantityBreaks: "",
  currencyCode: "",
  tone: "info",
  title: "Good to know",
  body: "Orders ship within two business days.",
  surveyKey: "",
  label: "",
  tiers: [
    {
      ...newTier,
      threshold: "50",
      label: "Free shipping",
      completedLabel: "You unlocked free shipping",
    },
  ],
  showSubscriptionToggle: false,
  description: "",
  variantId: "",
  defaultEnabled: false,
  allowSubscriptionUpgrade: false,
  steps: [{ ...newStep, heading: "Add one more to your order" }],
};

/** What changes with a new block's type: it starts in the location and slot that suit it. */
export const typeDefaults = (blockType: BlockType): Partial<BlockForm> => ({
  blockType,
  surface: defaultSurfaceForType(blockType),
  slot: defaultSlotForType(blockType),
});

/* Saving */

const CURRENCY_HELP = "Enter a 3-letter currency code such as USD or EUR.";
/** The currency whose precision applies: an unknown code reads with two decimals, like USD. */
export const precisionOf = (currencyCode: string) =>
  currencyDigitsOrUndefined(currencyCode) === undefined ? "USD" : currencyCode;

function currency(value: string): string | Failure {
  const code = value.trim().toUpperCase();
  return currencyDigitsOrUndefined(code) === undefined ? fail(CURRENCY_HELP) : code;
}

/** An amount above zero in minor units. Digits the currency does not have are refused, not rounded. */
function amount(value: string, label: string, currencyCode: string): number | Failure {
  const precision = precisionOf(currencyCode);
  const minor = parseDecimalMoneyToMinorUnits(value.trim(), precision);
  if (minor !== undefined && minor > 0) return minor;
  const digits = currencyDigits(precision);
  return fail(
    `Enter ${label} as an amount above 0${digits ? ` with up to ${digits} decimals` : " without decimals"}.`,
  );
}

/** Saved minor units as typed text, such as "75.5". */
export function major(value: unknown, currencyCode: string): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return "";
  const exact = formatMinorUnits(value, precisionOf(currencyCode));
  return exact.includes(".") ? exact.replace(/\.?0+$/, "") : exact;
}

function percent(value: string, label: string, min: number): number | Failure {
  const number = Number(value);
  return value.trim() && number >= min && number <= 100
    ? number
    : fail(`Enter ${label} as a number from ${min} to 100.`);
}

function variantIds(value: string): string[] | Failure {
  const ids = splitList(value);
  if (ids.length > 3) return fail("List up to 3 featured variants separated by commas.");
  for (const id of ids) {
    const checked = plain(id, "each featured variant ID", 512);
    if (failed(checked)) return checked;
  }
  return ids;
}

/** A slot the storefront asks for. Any other one saves fine but never reaches a shopper. */
export function placementSlot(
  value: string,
  surface: BlockSurface,
  noun = "funnels",
): string | Failure {
  const slot = value.trim();
  if (surface === "post_purchase")
    return slot === POST_PURCHASE_SLOT
      ? slot
      : fail(`Post-purchase ${noun} must use slot ${POST_PURCHASE_SLOT}.`);
  if (surface === "cart") return plain(slot, "a placement slot", 128);
  return KEY_RE.test(slot)
    ? slot
    : fail(
        "Use a slot of lowercase letters, numbers, hyphens or underscores, such as after_items.",
      );
}

const commonRules = (surface: BlockSurface): readonly TextRule<BlockForm>[] => [
  { field: "slot", read: (value) => placementSlot(value, surface) },
  { field: "displayOrder", read: whole("the display order", 0, 1000) },
  RULESET_RULE,
];
const heading: TextRule<BlockForm> = { field: "heading", read: text("a heading", 120) };
const ctaLabel: TextRule<BlockForm> = { field: "ctaLabel", read: text("a button label", 40) };
const offerCurrency: TextRule<BlockForm> = {
  field: "currencyCode",
  optional: true,
  read: currency,
};
const maxItems = (max: number): TextRule<BlockForm> => ({
  field: "maxItems",
  read: whole("the maximum items", 1, max),
});

const textRules: Readonly<Record<BlockType, readonly TextRule<BlockForm>[]>> = {
  upsell_offer: [
    heading,
    ctaLabel,
    maxItems(3),
    { field: "variantIds", optional: true, read: variantIds },
    {
      field: "experimentKey",
      optional: true,
      read: keyOf("Choose an experiment from the list."),
    },
    offerCurrency,
  ],
  callout_banner: [
    { field: "title", read: text("a title", 100) },
    { field: "body", read: text("body copy", 280) },
  ],
  survey_card: [{ field: "surveyKey", read: keyOf("Choose a survey to show.") }],
  control_holdout: [
    { field: "experimentKey", read: keyOf("Choose the experiment this holdout belongs to.") },
    { field: "label", optional: true, read: text("the label", 120) },
  ],
  smart_cart_progress_bar: [{ field: "currencyCode", read: currency }],
  smart_cart_cross_sell: [heading, ctaLabel, maxItems(6), offerCurrency],
  smart_cart_addon: [
    heading,
    { field: "description", optional: true, read: text("the description", 240) },
    { field: "variantId", read: text("a variant ID", 512) },
    { ...ctaLabel, optional: true },
    offerCurrency,
  ],
  post_purchase_funnel: [],
};

const flagsByType: Partial<
  Record<
    BlockType,
    readonly ("showSubscriptionToggle" | "defaultEnabled" | "allowSubscriptionUpgrade")[]
  >
> = {
  smart_cart_cross_sell: ["showSubscriptionToggle"],
  smart_cart_addon: ["defaultEnabled", "allowSubscriptionUpgrade"],
};

const tierRules: readonly TextRule<ProgressBarTierRow>[] = [
  { field: "label", read: text("a label for each tier", 80) },
  { field: "completedLabel", optional: true, read: text("each completed label", 80) },
];
const giftRule: TextRule<ProgressBarTierRow> = {
  field: "giftVariantId",
  read: text("a gift variant ID", 512),
};
const percentRule: TextRule<ProgressBarTierRow> = {
  field: "discountPercent",
  read: (value) => percent(value, "each percent discount", 1),
};

/** One tier patched onto `before`, the saved tier it came from. `shown` is how that tier read. */
function buildTier(
  row: ProgressBarTierRow,
  currencyCode: string,
  repriced: boolean,
  before: Json | undefined,
  shown: ProgressBarTierRow | undefined,
): Json | Failure {
  const { rewardType } = row;
  const tier: Json = { ...before, rewardType };
  const sameReward = before?.["rewardType"] === rewardType;
  // Another reward's settings mean nothing here. The same reward keeps every extra one.
  if (!sameReward)
    for (const field of ["giftVariantId", "discountPercent", "discountCents"]) delete tier[field];

  if (!shown || repriced || row.threshold !== shown.threshold) {
    const thresholdCents = amount(row.threshold, "each threshold", currencyCode);
    if (failed(thresholdCents)) return thresholdCents;
    tier["thresholdCents"] = thresholdCents;
  }
  const rewardRules =
    rewardType === "free_gift"
      ? [giftRule]
      : rewardType === "percent_discount"
        ? [percentRule]
        : [];
  const problem =
    applyText(tier, tierRules, row, shown) ??
    applyText(tier, rewardRules, row, sameReward ? shown : undefined);
  if (problem) return problem;

  if (rewardType === "fixed_discount") {
    if (!sameReward || repriced || row.discountAmount !== shown?.discountAmount) {
      const discountCents = amount(row.discountAmount, "each fixed discount", currencyCode);
      if (failed(discountCents)) return discountCents;
      tier["discountCents"] = discountCents;
    }
  } else if (repriced && tier["discountCents"] !== undefined) {
    // An amount the form does not show follows the currency like the ones it does.
    const discountCents = amount(row.discountAmount, "the amount off", currencyCode);
    if (failed(discountCents))
      return fail(
        `Tier ${row.label} has a saved amount off that ${currencyCode} cannot express. Change it in Source JSON first.`,
      );
    tier["discountCents"] = discountCents;
  }
  return tier;
}

function buildTiers(
  form: BlockForm,
  existing: Json | undefined,
  initial: BlockForm | undefined,
  currencyCode: string,
): Json[] | Failure {
  if (!form.tiers.length || form.tiers.length > MAX_ROWS)
    return fail(`Add 1 to ${MAX_ROWS} tiers.`);
  const saved = objects(existing?.["tiers"]);
  // Amounts are typed in major units, so a new currency means writing every tier again.
  const repriced = existing !== undefined && currencyCode !== existing["currencyCode"];
  const tiers: Json[] = [];
  for (const row of form.tiers) {
    const { savedIndex } = row;
    const [before, shown] =
      savedIndex === undefined ? [] : [saved[savedIndex], initial?.tiers[savedIndex]];
    const tier = buildTier(row, currencyCode, repriced, before, shown);
    if (failed(tier)) return tier;
    tiers.push(tier);
  }
  return new Set(tiers.map((tier) => tier["thresholdCents"])).size === tiers.length
    ? tiers
    : fail("Give each tier a different threshold.");
}

/** Limits the post-purchase signer enforces, which are stricter than the schema. */
const signedStepRules: readonly TextRule<FunnelStepRow>[] = [
  { field: "variantId", optional: true, read: text("a variant ID", 256) },
  {
    field: "discountPercent",
    optional: true,
    read: whole("each step discount", 0, 100),
  },
  { field: "timerSeconds", optional: true, read: whole("each timer in seconds", 15, 600) },
];
const stepRules: readonly TextRule<FunnelStepRow>[] = [
  { field: "heading", read: text("a heading for each step", 140) },
  { field: "subheading", optional: true, read: text("each subheading", 240) },
  RULESET_RULE,
  ...signedStepRules,
];

function buildSteps(
  form: BlockForm,
  existing: Json | undefined,
  published: BlockForm | undefined,
): Json[] | Failure {
  if (!form.steps.length || form.steps.length > MAX_ROWS)
    return fail(`Add 1 to ${MAX_ROWS} offer steps.`);
  const saved = objects(existing?.["steps"]);
  // Keys of removed steps stay taken, so a new step never inherits links meant for an old one.
  const taken = [
    ...saved.map((step) => str(step["stepKey"])),
    ...form.steps.map((s) => s.stepKey),
  ].filter((key) => key !== undefined);
  const steps: Json[] = [];
  for (const [index, row] of form.steps.entries()) {
    const before = row.stepKey ? saved.find((step) => step["stepKey"] === row.stepKey) : undefined;
    const stepKey = row.stepKey || uniqueKey(slug(row.heading) || `step-${index + 1}`, taken);
    taken.push(stepKey);
    const step: Json = { ...before, stepKey };
    const shown = before && published?.steps.find((item) => item.stepKey === stepKey);
    const problem = applyText(step, stepRules, row, shown);
    if (problem) return problem;
    if (step["rulesetKey"] === undefined && step["variantId"] === undefined)
      return fail(`Choose a ruleset or enter a variant ID for offer step ${index + 1}.`);
    steps.push(step);
  }
  const keys = new Set(steps.map((step) => step["stepKey"]));
  if (keys.size !== steps.length) return fail("Give each offer step a different key.");
  for (const step of steps)
    for (const next of [step["acceptNextStepKey"], step["declineNextStepKey"]])
      if (next !== undefined && !keys.has(next))
        return fail(
          `Step ${str(step["stepKey"])} leads to step ${str(next)}. Keep that step or change the link in Source JSON first.`,
        );
  return steps;
}

/** The settings of one type that are more than a line of text. */
function applyStructured(
  entry: Json,
  form: BlockForm,
  existing: Json | undefined,
  initial: BlockForm | undefined,
  published: BlockForm | undefined,
): Failure | null {
  const { blockType } = form;
  if (blockType === "upsell_offer") {
    if (form.surface === "thank_you" && form.mode === "one_click_order_amend") {
      entry["mode"] = "one_click_order_amend";
    } else {
      delete entry["mode"];
    }
  }
  if (blockType === "callout_banner" && form.tone !== initial?.tone) entry["tone"] = form.tone;
  for (const flag of flagsByType[blockType] ?? [])
    // These default to off, so a new block only names one that is on.
    if (form[flag] !== (initial?.[flag] ?? false)) entry[flag] = form[flag];
  if (
    OFFER_BLOCK_TYPES.has(blockType) &&
    !hasAdvancedBreaks(existing) &&
    form.quantityBreaks !== (initial?.quantityBreaks ?? "")
  ) {
    if (form.quantityBreaks.trim()) {
      const tiers = breakTiers(form.quantityBreaks);
      if (failed(tiers)) return tiers;
      entry["quantityBreakTiers"] = tiers;
    } else delete entry["quantityBreakTiers"];
  }
  const rows =
    blockType === "smart_cart_progress_bar"
      ? { tiers: buildTiers(form, existing, initial, str(entry["currencyCode"])) }
      : blockType === "post_purchase_funnel"
        ? { steps: buildSteps(form, existing, published) }
        : {};
  const problem = Object.values(rows).find(failed);
  if (problem) return problem;
  Object.assign(entry, rows);
  return null;
}

/**
 * The block the form describes, patched onto `existing` so settings it does not show survive. `base`
 * is the published block. Without one, placement and step values must be valid even when unchanged.
 */
export function buildBlockEntry(
  existing: Json | undefined,
  form: BlockForm,
  base: Json | null = existing ?? null,
): BuiltEntry {
  const { blockType, surface } = form;
  if (existing && existing["blockType"] !== blockType)
    return fail(
      `Block ${form.key} is saved as ${blockTypeLabel(str(existing["blockType"]))}. Create a new block to use another type.`,
    );
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  if (!surfacesByType[blockType].includes(surface))
    return fail(
      `${blockTypeLabel(blockType)} blocks cannot appear in this location. Choose ${surfacesForType(
        blockType,
      )
        .map(([, label]) => label)
        .join(" or ")}.`,
    );
  const initial = existing && blockFormFromEntry(existing);
  const published = base ? initial : undefined;
  const entry: Json = { ...existing, key: form.key, blockType, surface, enabled: form.enabled };
  const problem =
    applyText(entry, commonRules(surface), form, published) ??
    applyText(entry, textRules[blockType], form, initial) ??
    applyStructured(entry, form, existing, initial, published);
  if (problem) return problem;
  if (bundleCurrencyMissing(entry))
    return fail(
      "Keep a 3-letter currency code. The saved bundles on this block have fixed prices in it.",
    );
  const checked = BlockSchema.safeParse(entry);
  return checked.success
    ? { ok: true, entry }
    : fail(checked.error.issues[0]?.message ?? "Check the block settings.");
}

/** The saved values of a block. Settings it does not have are blank, never the create defaults. */
export function blockFormFromEntry(entry: Json): BlockForm {
  const field = (name: string) => str(entry[name]);
  const money = (value: unknown) => major(value, field("currencyCode"));
  const blockType = known(blockTypes, entry["blockType"], "upsell_offer");
  return {
    key: field("key"),
    blockType,
    enabled: entry["enabled"] !== false,
    surface: known(blockSurfaces, entry["surface"], defaultSurfaceForType(blockType)),
    slot: field("slot"),
    displayOrder: numeric(entry["displayOrder"], "0"),
    rulesetKey: field("rulesetKey"),
    heading: field("heading"),
    ctaLabel: field("ctaLabel"),
    mode: known(upsellModes, entry["mode"], "new_checkout"),
    maxItems: numeric(entry["maxItems"], "3"),
    variantIds: list(entry["variantIds"]).join(", "),
    experimentKey: field("experimentKey"),
    quantityBreaks: hasAdvancedBreaks(entry)
      ? ""
      : objects(entry["quantityBreakTiers"])
          .map((tier) => `${numeric(tier["minQuantity"])}:${numeric(tier["percentOff"])}`)
          .join(", "),
    currencyCode: field("currencyCode"),
    tone: known(blockTones, entry["tone"], "info"),
    title: field("title"),
    body: field("body"),
    surveyKey: field("surveyKey"),
    label: field("label"),
    tiers: objects(entry["tiers"]).map((tier, savedIndex) => ({
      threshold: money(tier["thresholdCents"]),
      rewardType: known(rewardTypes, tier["rewardType"], "free_shipping"),
      label: str(tier["label"]),
      completedLabel: str(tier["completedLabel"]),
      giftVariantId: str(tier["giftVariantId"]),
      discountPercent: numeric(tier["discountPercent"]),
      discountAmount: money(tier["discountCents"]),
      savedIndex,
    })),
    showSubscriptionToggle: entry["showSubscriptionToggle"] === true,
    description: field("description"),
    variantId: field("variantId"),
    defaultEnabled: entry["defaultEnabled"] === true,
    allowSubscriptionUpgrade: entry["allowSubscriptionUpgrade"] === true,
    steps: objects(entry["steps"]).map((step) => ({
      stepKey: str(step["stepKey"]),
      heading: str(step["heading"]),
      subheading: str(step["subheading"]),
      rulesetKey: str(step["rulesetKey"]),
      variantId: str(step["variantId"]),
      discountPercent: numeric(step["discountPercent"]),
      timerSeconds: numeric(step["timerSeconds"]),
    })),
  };
}

/** A copied step without the values the post-purchase signer refuses. */
function repairStep(step: Json, row: FunnelStepRow): Json {
  const copy = { ...step };
  for (const { field, read } of signedStepRules) {
    if (copy[field] === undefined) continue;
    const value = read(row[field] ?? "");
    if (!failed(value)) copy[field] = value;
    // A step needs a product, so its only one stays for the editor to point out.
    else if (field !== "variantId" || copy["rulesetKey"] !== undefined) delete copy[field];
  }
  return copy;
}

/**
 * A disabled copy under a free key. An upsell copy leaves its experiment, so it cannot join a test.
 * Saved values that never reach shoppers are repaired, as they would be on any other new block.
 */
export function duplicateBlock(entry: Json, taken: readonly string[]): Json {
  const copy: Json = {
    ...structuredClone(entry),
    key: uniqueKey(str(entry["key"]).slice(0, 123) + "-copy", taken),
    enabled: false,
  };
  if (entry["blockType"] === "upsell_offer") delete copy["experimentKey"];
  const { blockType, surface, slot, steps } = blockFormFromEntry(entry);
  const placed = placementSlot(slot, surface);
  copy["slot"] = failed(placed) ? defaultSlotForType(blockType, surface) : placed;
  if (blockType === "post_purchase_funnel")
    copy["steps"] = objects(copy["steps"]).map((step, index) => repairStep(step, steps[index]!));
  return copy;
}

const isSet = (value: unknown) =>
  Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;

const advancedLabels = [
  ["cartTransformBundles", "bundles"],
  ["customAttributes", "custom line attributes"],
  ["attributeBinding", "line attribute rules"],
  ["flowBindings", "configurator links"],
  ["excludedVariantIds", "excluded variants"],
  ["excludedTags", "excluded tags"],
  ["requiredProductIds", "required products"],
  ["requiredVariantIds", "required variants"],
  ["requiredTags", "required tags"],
  ["autoRemoveOrphan", "automatic add-on removal"],
  ["sellingPlanGroupKey", "selling plan group"],
  ["sellingPlanId", "selling plan"],
] as const;
const stepLabels = [
  ["quantityBreakTiers", "step quantity breaks"],
  ["attributeBinding", "step line attribute rules"],
  ["flowBindings", "step configurator links"],
  ["acceptNextStepKey", "next step after accepting"],
  ["declineNextStepKey", "next step after declining"],
] as const;

/** Settings of a saved block that the block form keeps but does not show. */
export function blockAdvancedSettings(entry: Json): readonly string[] {
  const steps = objects(entry["steps"]);
  return [
    ...(hasAdvancedBreaks(entry) ? ["fixed-amount quantity breaks"] : []),
    ...advancedLabels.flatMap(([field, label]) => (isSet(entry[field]) ? [label] : [])),
    ...stepLabels.flatMap(([field, label]) =>
      steps.some((step) => isSet(step[field])) ? [label] : [],
    ),
  ];
}
