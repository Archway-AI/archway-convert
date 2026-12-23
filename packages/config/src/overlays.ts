import { z } from "zod";
import { canonicalizeProfile, compareCodeUnits, computeProfileDigest } from "./canonical.ts";
import { currencyDigitsOrUndefined, isKnownCurrencyCode } from "./currency.ts";
import { planProfileDiff, type ProfileDiffPlan } from "./diff.ts";
import {
  toConvertConfigV1,
  validateConvertConfigV1,
  type ConvertConfigDocumentV1,
} from "./envelope-v1.ts";
import { jsonShapeErrors } from "./json-shape.ts";
import {
  cartTransformBundlesHaveAmounts,
  type CartTransformBundle,
  HostBindingSchema,
  parseConvertProfile,
  scanForSecretsOrPii,
  type ConvertProfile,
} from "./schema.ts";

/**
 * Multi-store / multi-market overlays: one base `convert-profile.json` plus a small, typed overlay per store
 * compiles to a complete, validated profile. Every overlay target must name an existing resource; anything the
 * overlay cannot apply cleanly is an error, never a silent skip.
 */

const OVERLAY_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const OVERLAY_DOMAINS = [
  "rulesets",
  "blocks",
  "promoPlacements",
  "surveys",
  "experiments",
  "landingPages",
] as const;
export type OverlayDomain = (typeof OVERLAY_DOMAINS)[number];
/** A resource key, optionally qualified by its domain (`blocks:blk_x`) when two domains share a key. */
const TARGET_REF_RE =
  /^(?:(?:rulesets|blocks|promoPlacements|surveys|experiments|landingPages):)?[a-z0-9_][a-z0-9_.-]{0,127}$/;
const FORBIDDEN_REF_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TargetRef = z
  .string()
  .regex(TARGET_REF_RE, "Expected a resource key, optionally prefixed with its domain")
  .refine((key) => !FORBIDDEN_REF_KEYS.has(key), "Forbidden key");

const hostShape = HostBindingSchema.shape;
/** Optional host fields an overlay may also delete with `null`. */
const OverlayHostSchema = z.strictObject({
  adapter: hostShape.adapter.optional(),
  deployment: hostShape.deployment.optional(),
  apiVersion: z.string().min(1).max(32).optional(),
  scopes: z.array(z.string().min(1).max(128)).optional(),
  shopId: hostShape.shopId.unwrap().nullable().optional(),
  clientId: hostShape.clientId.unwrap().nullable().optional(),
  shopDomain: hostShape.shopDomain.unwrap().nullable().optional(),
  secretSlotRef: hostShape.secretSlotRef.unwrap().nullable().optional(),
  webhookSecretSlotRef: hostShape.webhookSecretSlotRef.unwrap().nullable().optional(),
  checkoutBlockProviderId: hostShape.checkoutBlockProviderId.unwrap().nullable().optional(),
});

const CurrencyCode = z
  .string()
  .regex(/^[A-Z]{3}$/, "Expected an uppercase ISO-4217 code")
  .refine(isKnownCurrencyCode, "Unknown ISO-4217 currency code");
const OverlayText = z.string().min(1).max(2000);

const ThresholdOverrideSchema = z
  .strictObject({
    tierThresholdsCents: z.array(z.int().positive()).min(1).max(5).optional(),
    freeShippingThresholdCents: z.int().nonnegative().optional(),
    /** Replacement `discountCents`, one per fixed_discount tier, in ascending threshold order. */
    tierDiscountCents: z.array(z.int().positive()).min(1).max(5).optional(),
  })
  .refine(
    (o) =>
      o.tierThresholdsCents !== undefined ||
      o.freeShippingThresholdCents !== undefined ||
      o.tierDiscountCents !== undefined,
    "Threshold override must set tierThresholdsCents, freeShippingThresholdCents or tierDiscountCents",
  )
  .refine(
    (o) => (o.tierThresholdsCents ?? []).every((c, i, all) => i === 0 || all[i - 1]! < c),
    "tierThresholdsCents must be strictly ascending",
  );

/**
 * Replacement Cart Transform fixed prices, one entry per bundle in the block's `cartTransformBundles` order. A
 * priced `lines_merge` bundle takes `fixedBundlePriceCents`; a `line_expand` bundle takes `fixedUnitPriceCents`,
 * one per fixed-price component in order; an unpriced bundle takes `{}`.
 */
const BundlePriceOverrideSchema = z.strictObject({
  fixedBundlePriceCents: z.int().nonnegative().optional(),
  fixedUnitPriceCents: z.array(z.int().nonnegative()).min(1).max(150).optional(),
});

/**
 * Replacement amounts for one quantity-break ladder, one entry per tier in `minQuantity` order: a `percentOff` tier
 * takes `{}`, a `fixedCentsOff` tier takes `{ fixedCentsOff }`, a `fixedUnitPriceCents` tier takes
 * `{ fixedUnitPriceCents }`. Fixed amounts are only meaningful in one currency, so any currency change needs them.
 */
const QuantityBreakAmountSchema = z.union([
  z.strictObject({}),
  z.strictObject({ fixedCentsOff: z.int().min(1) }),
  z.strictObject({ fixedUnitPriceCents: z.int().nonnegative() }),
]);
const QuantityBreakLadderSchema = z.array(QuantityBreakAmountSchema).min(1).max(100);
const StepKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/, "Expected a post-purchase stepKey");
const QuantityBreakOverrideSchema = z
  .strictObject({
    /** The block's own `quantityBreakTiers` (upsell, cross-sell and add-on offers). */
    quantityBreakTiers: QuantityBreakLadderSchema.optional(),
    /** Per post-purchase step `quantityBreakTiers`, keyed by `stepKey` (post_purchase_funnel blocks). */
    steps: z.record(StepKey, QuantityBreakLadderSchema).optional(),
  })
  .refine(
    (o) => o.quantityBreakTiers !== undefined || Object.keys(o.steps ?? {}).length > 0,
    "Quantity break override must set quantityBreakTiers or steps",
  );

/**
 * Any other minor-unit field (rule condition ranges, collection price filters, upgrade price deltas, promo
 * `cart_value` triggers, ...), addressed as `<domain>:<key>/<segment>/.../<field>Cents`. Nested array elements are
 * addressed by their `id` or `stepKey` when every sibling has a unique one, otherwise by index. The currency-change
 * diagnostic prints the exact address to use.
 */
const MonetaryPath = z
  .string()
  .max(512)
  .regex(
    /^(?:rulesets|blocks|promoPlacements|surveys|experiments|landingPages):[a-z0-9_][a-z0-9_.-]{0,127}(?:\/[A-Za-z0-9_.-]{1,128})+Cents$/,
    "Expected <domain>:<key>/<path>/<field>Cents",
  )
  .refine(
    (path) => !path.split(/[:/]/).some((segment) => FORBIDDEN_REF_KEYS.has(segment)),
    "Forbidden key",
  );

const CopyOverrideEntrySchema = z
  .strictObject({
    heading: OverlayText.optional(),
    body: OverlayText.optional(),
    ctaLabel: OverlayText.optional(),
    messages: z.array(OverlayText).min(1).max(20).optional(),
    /** Progress-bar tier labels, in ascending threshold order. */
    tierLabels: z.array(OverlayText).min(1).max(5).optional(),
    tierCompletedLabels: z.array(OverlayText).min(1).max(5).optional(),
  })
  .refine((o) => Object.keys(o).length > 0, "Copy override must set at least one field");

export const ConvertOverlaySchema = z.strictObject({
  overlayKey: z.string().regex(OVERLAY_KEY_RE, "overlayKey must be a lowercase slug"),
  description: z.string().min(1).max(500).optional(),
  host: OverlayHostSchema.optional(),
  currencyCode: CurrencyCode.optional(),
  thresholdOverrides: z.record(TargetRef, ThresholdOverrideSchema).optional(),
  cartTransformPriceOverrides: z
    .record(TargetRef, z.array(BundlePriceOverrideSchema).min(1))
    .optional(),
  quantityBreakOverrides: z.record(TargetRef, QuantityBreakOverrideSchema).optional(),
  monetaryOverrides: z.record(MonetaryPath, z.int()).optional(),
  targetingOverrides: z
    .strictObject({
      countries: z
        .array(z.string().regex(/^[A-Z]{2}$/, "Expected an uppercase ISO-3166 alpha-2 code"))
        .min(1)
        .max(250),
      replaceCountries: z.boolean().optional(),
    })
    .optional(),
  copyOverrides: z.record(TargetRef, CopyOverrideEntrySchema).optional(),
  enableFlags: z.record(TargetRef, z.boolean()).optional(),
});
export type ConvertOverlay = z.infer<typeof ConvertOverlaySchema>;

export type ParseOverlayResult =
  | { readonly ok: true; readonly value: ConvertOverlay }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Shape-checks, secret/PII-scans and strictly parses an overlay document. */
export function parseConvertOverlay(input: unknown): ParseOverlayResult {
  const shape = jsonShapeErrors(input, "$overlay");
  if (shape.length > 0) return { ok: false, errors: shape };
  const security = scanForSecretsOrPii(input, "$overlay");
  if (security.length > 0) return { ok: false, errors: [...new Set(security)] };
  const parsed = ConvertOverlaySchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: [
        ...new Set(
          parsed.error.issues.map(
            (issue) =>
              `$overlay${issue.path.length ? `.${issue.path.join(".")}` : ""}: ${issue.message}`,
          ),
        ),
      ],
    };
  }
  return { ok: true, value: parsed.data };
}

export type ResolveOverlayResult =
  | {
      readonly ok: true;
      readonly overlayKey: string;
      readonly profile: ConvertProfile;
      readonly digest: string;
      readonly envelopeV1: ConvertConfigDocumentV1;
    }
  | { readonly ok: false; readonly overlayKey: string | null; readonly errors: readonly string[] };

type Profile = ConvertProfile;
type Block = Profile["blocks"][number];
type Promo = NonNullable<Profile["promoPlacements"]>[number];

interface Target {
  readonly domain: OverlayDomain;
  readonly key: string;
  readonly index: number;
}

function keysOf(profile: Profile, domain: OverlayDomain): readonly string[] {
  switch (domain) {
    case "rulesets":
      return profile.rulesets.map((r) => r.id);
    case "blocks":
      return profile.blocks.map((b) => b.key);
    case "promoPlacements":
      return (profile.promoPlacements ?? []).map((p) => p.key);
    case "surveys":
      return profile.surveys.map((s) => s.key);
    case "experiments":
      return profile.experiments.map((e) => e.key);
    case "landingPages":
      return profile.landingPages.map((l) => l.key);
  }
}

/** Resolves a target reference to exactly one resource, or explains why it cannot. */
function resolveTarget(
  profile: Profile,
  ref: string,
  allowed: readonly OverlayDomain[],
): Target | string {
  const colon = ref.indexOf(":");
  const qualified = colon === -1 ? null : (ref.slice(0, colon) as OverlayDomain);
  const key = colon === -1 ? ref : ref.slice(colon + 1);
  const domains = qualified === null ? allowed : allowed.filter((d) => d === qualified);
  if (qualified !== null && domains.length === 0) {
    return `"${ref}" names domain "${qualified}", which this override cannot target`;
  }
  const matches: Target[] = [];
  for (const domain of domains) {
    const index = keysOf(profile, domain).indexOf(key);
    if (index !== -1) matches.push({ domain, key, index });
  }
  if (matches.length === 0) return `unknown target key "${ref}"`;
  if (matches.length > 1) {
    return `ambiguous target key "${ref}" matches ${matches.map((m) => m.domain).join(", ")}; prefix it with its domain`;
  }
  return matches[0]!;
}

const sortedEntries = <T>(record: Record<string, T> | undefined): Array<[string, T]> =>
  Object.entries(record ?? {}).toSorted(([a], [b]) => compareCodeUnits(a, b));

function applyHost(profile: Profile, host: NonNullable<ConvertOverlay["host"]>): void {
  const next: Record<string, unknown> = { ...profile.host };
  for (const [field, value] of Object.entries(host)) {
    if (value === undefined) continue;
    if (value === null) delete next[field];
    else next[field] = value;
  }
  profile.host = next as Profile["host"];
}

/** Ascending tier indexes, so overrides line up with the canonical (sorted) tier order. */
function ascendingTierOrder(tiers: ReadonlyArray<{ readonly thresholdCents: number }>): number[] {
  return tiers
    .map((tier, index) => ({ cents: tier.thresholdCents, index }))
    .toSorted((a, b) => a.cents - b.cents || a.index - b.index)
    .map(({ index }) => index);
}

/** Domain-qualified keys whose monetary amounts the overlay replaced in full, for currency switch checks. */
interface MoneyCoverage {
  /** Progress bars with every tier threshold replaced; promo bars with their free-shipping threshold replaced. */
  readonly thresholds: Set<string>;
  /** Progress bars with every fixed_discount `discountCents` replaced. */
  readonly tierDiscounts: Set<string>;
  /** Cart offer blocks with every Cart Transform fixed price replaced. */
  readonly bundlePrices: Set<string>;
  /** `blocks:<key>` (own ladder) or `blocks:<key>/steps/<stepKey>` with every quantity-break amount replaced. */
  readonly quantityBreaks: Set<string>;
  /** Monetary paths replaced through `monetaryOverrides`. */
  readonly monetaryPaths: Set<string>;
}

/**
 * Every nonzero monetary amount, thresholds included, is denominated in its source currency, so it must be replaced
 * explicitly on any currency change (USD -> CAD as much as USD -> JPY). Zero thresholds mean the same in every
 * currency and carry over. An amount whose source currency is unknown always needs replacing.
 */
function applyCurrency(
  profile: Profile,
  currencyCode: string,
  covered: MoneyCoverage,
  errors: string[],
): void {
  const digits = currencyDigitsOrUndefined(currencyCode);
  const changed = (from: string | undefined): boolean =>
    from === undefined || from !== currencyCode;
  const why = (from: string | undefined): string =>
    from !== undefined && currencyDigitsOrUndefined(from) !== digits
      ? "changes minor-unit digits"
      : "would carry thresholds across currencies";
  const path = "$overlay.currencyCode";

  profile.blocks = profile.blocks.map((block): Block => {
    if (block.blockType === "smart_cart_progress_bar") {
      const from = block.currencyCode;
      if (
        changed(from) &&
        block.tiers.some((tier) => tier.thresholdCents > 0) &&
        !covered.thresholds.has(`blocks:${block.key}`)
      ) {
        errors.push(
          `${path}: ${from} -> ${currencyCode} ${why(from)}; set thresholdOverrides for block "${block.key}" with tierThresholdsCents covering every tier`,
        );
      }
      if (
        from !== currencyCode &&
        block.tiers.some((tier) => tier.rewardType === "fixed_discount") &&
        !covered.tierDiscounts.has(`blocks:${block.key}`)
      ) {
        errors.push(
          `${path}: ${from} -> ${currencyCode} would carry fixed_discount amounts across currencies; set thresholdOverrides for block "${block.key}" with tierDiscountCents`,
        );
      }
      return { ...block, currencyCode };
    }
    if (
      "currencyCode" in block ||
      ("cartTransformBundles" in block && block.cartTransformBundles)
    ) {
      const priced =
        "cartTransformBundles" in block &&
        cartTransformBundlesHaveAmounts(block.cartTransformBundles);
      const from = "currencyCode" in block ? block.currencyCode : undefined;
      if (from === undefined && !priced) return block;
      if (priced && from !== currencyCode && !covered.bundlePrices.has(`blocks:${block.key}`)) {
        errors.push(
          `${path}: ${from ?? "(no currencyCode)"} -> ${currencyCode} would carry Cart Transform fixed prices across currencies; set cartTransformPriceOverrides for block "${block.key}"`,
        );
      }
      return { ...block, currencyCode } as Block;
    }
    return block;
  });

  if (profile.promoPlacements) {
    profile.promoPlacements = profile.promoPlacements.map((promo): Promo => {
      if (promo.kind !== "promo_bar") return promo;
      if (promo.currencyCode === undefined && promo.freeShippingThresholdCents === undefined) {
        return promo;
      }
      if (
        promo.freeShippingThresholdCents !== undefined &&
        promo.freeShippingThresholdCents > 0 &&
        changed(promo.currencyCode) &&
        !covered.thresholds.has(`promoPlacements:${promo.key}`)
      ) {
        errors.push(
          promo.currencyCode === undefined
            ? `${path}: promo "${promo.key}" has freeShippingThresholdCents but no currencyCode, so it cannot move to ${currencyCode}; set thresholdOverrides for promo "${promo.key}"`
            : `${path}: ${promo.currencyCode} -> ${currencyCode} ${why(promo.currencyCode)}; set thresholdOverrides for promo "${promo.key}"`,
        );
      }
      return { ...promo, currencyCode };
    });
  }
}

/** The one currency every block and promo bar names, or undefined when they name none or disagree. */
function sourceCurrencyOf(profile: Profile): string | undefined {
  const codes = new Set<string>();
  for (const block of profile.blocks) {
    if ("currencyCode" in block && typeof block.currencyCode === "string")
      codes.add(block.currencyCode);
  }
  for (const promo of profile.promoPlacements ?? []) {
    if ("currencyCode" in promo && typeof promo.currencyCode === "string")
      codes.add(promo.currencyCode);
  }
  return codes.size === 1 ? [...codes][0] : undefined;
}

type QuantityBreakTier = NonNullable<
  Extract<Block, { blockType: "upsell_offer" }>["quantityBreakTiers"]
>[number];
type QuantityBreakAmount = z.infer<typeof QuantityBreakAmountSchema>;

const hasFixedBreak = (tiers: readonly QuantityBreakTier[] | undefined): boolean =>
  (tiers ?? []).some((tier) => "fixedCentsOff" in tier || "fixedUnitPriceCents" in tier);

/** First fixed quantity-break amount, as `<index>/<field>`, for diagnostics. */
function firstFixedBreak(tiers: readonly QuantityBreakTier[]): string {
  const index = tiers.findIndex((tier) => "fixedCentsOff" in tier || "fixedUnitPriceCents" in tier);
  return `${index}/${"fixedCentsOff" in tiers[index]! ? "fixedCentsOff" : "fixedUnitPriceCents"}`;
}

/** Replaces every amount in one ladder; tier count and kinds must match exactly, `minQuantity` never changes. */
function overrideBreakLadder(
  tiers: readonly QuantityBreakTier[] | undefined,
  amounts: readonly QuantityBreakAmount[],
  path: string,
  errors: string[],
): QuantityBreakTier[] | undefined {
  if (!tiers || tiers.length === 0) {
    errors.push(`${path}: target has no quantityBreakTiers to replace`);
    return undefined;
  }
  if (amounts.length !== tiers.length) {
    errors.push(
      `${path}: expected ${tiers.length} entries, one per quantity break tier, got ${amounts.length}`,
    );
    return undefined;
  }
  const next: QuantityBreakTier[] = [];
  for (const [i, tier] of tiers.entries()) {
    const amount = amounts[i]!;
    if ("fixedCentsOff" in tier) {
      if (!("fixedCentsOff" in amount)) {
        errors.push(
          `${path}.${i}: tier ${i} is fixedCentsOff; set { "fixedCentsOff": <minor units> }`,
        );
        return undefined;
      }
      next.push({ minQuantity: tier.minQuantity, fixedCentsOff: amount.fixedCentsOff });
    } else if ("fixedUnitPriceCents" in tier) {
      if (!("fixedUnitPriceCents" in amount)) {
        errors.push(
          `${path}.${i}: tier ${i} is fixedUnitPriceCents; set { "fixedUnitPriceCents": <minor units> }`,
        );
        return undefined;
      }
      next.push({ minQuantity: tier.minQuantity, fixedUnitPriceCents: amount.fixedUnitPriceCents });
    } else {
      if (Object.keys(amount).length > 0) {
        errors.push(`${path}.${i}: tier ${i} is percentOff and takes {}`);
        return undefined;
      }
      next.push({ ...tier });
    }
  }
  return next;
}

function applyQuantityBreaks(
  profile: Profile,
  overrides: ConvertOverlay["quantityBreakOverrides"],
  errors: string[],
  covered: MoneyCoverage,
): void {
  for (const [ref, entry] of sortedEntries(overrides)) {
    const path = `$overlay.quantityBreakOverrides.${ref}`;
    const target = resolveTarget(profile, ref, ["blocks"]);
    if (typeof target === "string") {
      errors.push(`${path}: ${target}`);
      continue;
    }
    const block = profile.blocks[target.index]! as Block & Record<string, unknown>;
    const before = errors.length;
    let next: Record<string, unknown> = block;
    if (entry.quantityBreakTiers !== undefined) {
      if (!("quantityBreakTiers" in block)) {
        errors.push(
          `${path}.quantityBreakTiers: block "${block.key}" is a ${block.blockType} and has no quantityBreakTiers`,
        );
      } else {
        const tiers = overrideBreakLadder(
          block["quantityBreakTiers"] as QuantityBreakTier[] | undefined,
          entry.quantityBreakTiers,
          `${path}.quantityBreakTiers`,
          errors,
        );
        if (tiers) next = { ...next, quantityBreakTiers: tiers };
      }
    }
    const stepEntries = sortedEntries(entry.steps);
    if (stepEntries.length > 0) {
      if (block.blockType !== "post_purchase_funnel") {
        errors.push(
          `${path}.steps: block "${block.key}" is a ${block.blockType}, not a post_purchase_funnel`,
        );
      } else {
        const steps = block.steps.map((step) => ({ ...step }));
        for (const [stepKey, amounts] of stepEntries) {
          const step = steps.find((s) => s.stepKey === stepKey);
          if (!step) {
            errors.push(`${path}.steps.${stepKey}: unknown stepKey in block "${block.key}"`);
            continue;
          }
          const tiers = overrideBreakLadder(
            step.quantityBreakTiers,
            amounts,
            `${path}.steps.${stepKey}`,
            errors,
          );
          if (tiers) step.quantityBreakTiers = tiers;
        }
        next = { ...next, steps };
      }
    }
    if (errors.length > before) continue;
    profile.blocks[target.index] = next as Block;
    if (entry.quantityBreakTiers !== undefined) covered.quantityBreaks.add(`blocks:${block.key}`);
    for (const [stepKey] of stepEntries) {
      covered.quantityBreaks.add(`blocks:${block.key}/steps/${stepKey}`);
    }
  }
}

interface MonetaryLeaf {
  readonly holder: Record<string, unknown>;
  readonly field: string;
}

/** Subtrees whose amounts have their own override and currency check. */
const DEDICATED_MONEY_KEYS = new Set(["cartTransformBundles", "quantityBreakTiers"]);

/**
 * Every minor-unit (`*Cents`) number in the overlay domains that no dedicated override covers, keyed by the
 * address `monetaryOverrides` uses. Progress bar tiers, promo bar free-shipping thresholds, Cart Transform prices
 * and quantity breaks are checked by their own rules and left out.
 */
function monetaryLeaves(profile: Profile): Map<string, MonetaryLeaf> {
  const leaves = new Map<string, MonetaryLeaf>();
  const walk = (node: unknown, path: string, skip: ReadonlySet<string>): void => {
    if (Array.isArray(node)) {
      const ids = node.map((item) => {
        const record = item as Record<string, unknown> | null;
        const id = record?.["id"] ?? record?.["stepKey"];
        return typeof id === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(id) ? id : undefined;
      });
      const byId = ids.every((id) => id !== undefined) && new Set(ids).size === ids.length;
      node.forEach((item, i) => walk(item, `${path}/${byId ? ids[i]! : i}`, new Set()));
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    for (const [field, value] of Object.entries(record)) {
      if (skip.has(field) || DEDICATED_MONEY_KEYS.has(field)) continue;
      if (typeof value === "number" && field.endsWith("Cents")) {
        leaves.set(`${path}/${field}`, { holder: record, field });
      } else if (value !== null && typeof value === "object") {
        walk(value, `${path}/${field}`, new Set());
      }
    }
  };
  for (const domain of OVERLAY_DOMAINS) {
    const keys = keysOf(profile, domain);
    collectionOf(profile, domain).forEach((resource, i) => {
      const skip = new Set<string>();
      if (resource["blockType"] === "smart_cart_progress_bar") skip.add("tiers");
      if (resource["kind"] === "promo_bar") skip.add("freeShippingThresholdCents");
      walk(resource, `${domain}:${keys[i]!}`, skip);
    });
  }
  return leaves;
}

function applyMonetaryOverrides(
  profile: Profile,
  overrides: ConvertOverlay["monetaryOverrides"],
  errors: string[],
  covered: MoneyCoverage,
): void {
  const entries = sortedEntries(overrides);
  if (entries.length === 0) return;
  const leaves = monetaryLeaves(profile);
  for (const [address, value] of entries) {
    const leaf = leaves.get(address);
    if (!leaf) {
      errors.push(
        `$overlay.monetaryOverrides.${address}: no such monetary field (quantity breaks, Cart Transform prices and progress/promo bar thresholds use their dedicated overrides)`,
      );
      continue;
    }
    leaf.holder[leaf.field] = value;
    covered.monetaryPaths.add(address);
  }
}

const fromLabel = (from: string | undefined): string => from ?? "(unknown currency)";

/**
 * Quantity-break fixed amounts and every remaining `*Cents` field are wrong in any other currency, so on any
 * currency change each must be replaced explicitly; nothing source-currency leaks into the target market. Zero
 * amounts mean the same in every currency and pass. The source currency is the block's own `currencyCode`, else
 * the one currency the profile names; an unknown source always counts as a change.
 */
function auditMonetaryFields(
  profile: Profile,
  sourceCurrency: string | undefined,
  currencyCode: string,
  covered: MoneyCoverage,
  errors: string[],
): void {
  const path = "$overlay.currencyCode";
  for (const block of profile.blocks) {
    if ("quantityBreakTiers" in block && hasFixedBreak(block.quantityBreakTiers)) {
      const from = ("currencyCode" in block ? block.currencyCode : undefined) ?? sourceCurrency;
      if (from !== currencyCode && !covered.quantityBreaks.has(`blocks:${block.key}`)) {
        errors.push(
          `${path}: ${fromLabel(from)} -> ${currencyCode} would carry blocks:${block.key}/quantityBreakTiers/${firstFixedBreak(block.quantityBreakTiers!)} across currencies; set quantityBreakOverrides for block "${block.key}" with quantityBreakTiers`,
        );
      }
    }
    if (block.blockType === "post_purchase_funnel") {
      for (const step of block.steps) {
        if (!hasFixedBreak(step.quantityBreakTiers)) continue;
        if (
          sourceCurrency !== currencyCode &&
          !covered.quantityBreaks.has(`blocks:${block.key}/steps/${step.stepKey}`)
        ) {
          errors.push(
            `${path}: ${fromLabel(sourceCurrency)} -> ${currencyCode} would carry blocks:${block.key}/steps/${step.stepKey}/quantityBreakTiers/${firstFixedBreak(step.quantityBreakTiers!)} across currencies; set quantityBreakOverrides for block "${block.key}" with steps.${step.stepKey}`,
          );
        }
      }
    }
  }
  if (sourceCurrency === currencyCode) return;
  for (const [address, leaf] of monetaryLeaves(profile)) {
    if (leaf.holder[leaf.field] === 0 || covered.monetaryPaths.has(address)) continue;
    errors.push(
      `${path}: ${fromLabel(sourceCurrency)} -> ${currencyCode} would carry ${leaf.field} at ${address} across currencies; set monetaryOverrides["${address}"]`,
    );
  }
}

function applyThresholds(
  profile: Profile,
  overrides: ConvertOverlay["thresholdOverrides"],
  errors: string[],
  covered: MoneyCoverage,
): void {
  for (const [ref, override] of sortedEntries(overrides)) {
    const path = `$overlay.thresholdOverrides.${ref}`;
    const target = resolveTarget(profile, ref, ["blocks", "promoPlacements"]);
    if (typeof target === "string") {
      errors.push(`${path}: ${target}`);
      continue;
    }
    if (target.domain === "blocks") {
      const block = profile.blocks[target.index]!;
      if (block.blockType !== "smart_cart_progress_bar") {
        errors.push(
          `${path}: block "${block.key}" is a ${block.blockType}, not a smart_cart_progress_bar`,
        );
        continue;
      }
      const tiers = block.tiers.map((tier) => ({ ...tier }));
      const order = ascendingTierOrder(tiers);
      if (override.tierThresholdsCents !== undefined) {
        if (override.tierThresholdsCents.length !== tiers.length) {
          errors.push(
            `${path}.tierThresholdsCents: expected ${tiers.length} thresholds for block "${block.key}", got ${override.tierThresholdsCents.length}`,
          );
          continue;
        }
        order.forEach((tierIndex, i) => {
          tiers[tierIndex]!.thresholdCents = override.tierThresholdsCents![i]!;
        });
      }
      if (override.freeShippingThresholdCents !== undefined) {
        const shipping = tiers.filter((tier) => tier.rewardType === "free_shipping");
        if (shipping.length !== 1) {
          errors.push(
            `${path}.freeShippingThresholdCents: block "${block.key}" needs exactly one free_shipping tier, has ${shipping.length}`,
          );
          continue;
        }
        if (override.freeShippingThresholdCents === 0) {
          errors.push(
            `${path}.freeShippingThresholdCents: progress bar thresholds must be positive`,
          );
          continue;
        }
        shipping[0]!.thresholdCents = override.freeShippingThresholdCents;
      }
      if (override.tierDiscountCents !== undefined) {
        const fixed = order.filter(
          (tierIndex) => tiers[tierIndex]!.rewardType === "fixed_discount",
        );
        if (fixed.length !== override.tierDiscountCents.length) {
          errors.push(
            `${path}.tierDiscountCents: expected ${fixed.length} amounts for the fixed_discount tiers of block "${block.key}", got ${override.tierDiscountCents.length}`,
          );
          continue;
        }
        fixed.forEach((tierIndex, i) => {
          tiers[tierIndex]!.discountCents = override.tierDiscountCents![i]!;
        });
        covered.tierDiscounts.add(`blocks:${block.key}`);
      }
      if (
        override.tierThresholdsCents !== undefined ||
        (override.freeShippingThresholdCents !== undefined && tiers.length === 1)
      ) {
        covered.thresholds.add(`blocks:${block.key}`);
      }
      profile.blocks[target.index] = { ...block, tiers };
    } else {
      const promo = profile.promoPlacements![target.index]!;
      if (promo.kind !== "promo_bar") {
        errors.push(`${path}: promo "${promo.key}" is a ${promo.kind}, not a promo_bar`);
        continue;
      }
      if (override.tierThresholdsCents !== undefined || override.tierDiscountCents !== undefined) {
        errors.push(
          `${path}.${override.tierThresholdsCents !== undefined ? "tierThresholdsCents" : "tierDiscountCents"}: promo bars have no tiers`,
        );
        continue;
      }
      if (override.freeShippingThresholdCents === undefined) continue;
      covered.thresholds.add(`promoPlacements:${promo.key}`);
      profile.promoPlacements![target.index] = {
        ...promo,
        freeShippingThresholdCents: override.freeShippingThresholdCents,
      };
    }
  }
}

type Bundle = z.output<typeof CartTransformBundle>;
type BundlePriceOverride = z.infer<typeof BundlePriceOverrideSchema>;

/** Replaces one bundle's fixed prices; every fixed price must be replaced and nothing unpriced gains one. */
function overrideBundlePrices(
  bundle: Bundle,
  entry: BundlePriceOverride,
  path: string,
  errors: string[],
): Bundle {
  if (bundle.type === "lines_merge") {
    if (entry.fixedUnitPriceCents !== undefined) {
      errors.push(`${path}.fixedUnitPriceCents: lines_merge bundles have no fixedUnitPriceCents`);
    }
    if (bundle.fixedBundlePriceCents === undefined) {
      if (entry.fixedBundlePriceCents !== undefined) {
        errors.push(
          `${path}.fixedBundlePriceCents: bundle has no fixedBundlePriceCents to replace`,
        );
      }
      return bundle;
    }
    if (entry.fixedBundlePriceCents === undefined) {
      errors.push(`${path}: set fixedBundlePriceCents to replace the bundle's fixed price`);
      return bundle;
    }
    return { ...bundle, fixedBundlePriceCents: entry.fixedBundlePriceCents };
  }
  if (entry.fixedBundlePriceCents !== undefined) {
    errors.push(`${path}.fixedBundlePriceCents: line_expand bundles have no fixedBundlePriceCents`);
  }
  const fixedCount = bundle.components.filter((part) => "fixedUnitPriceCents" in part).length;
  const prices = entry.fixedUnitPriceCents ?? [];
  if (prices.length !== fixedCount) {
    errors.push(
      `${path}.fixedUnitPriceCents: expected ${fixedCount} prices for the bundle's fixed-price components, got ${prices.length}`,
    );
    return bundle;
  }
  let next = 0;
  return {
    ...bundle,
    components: bundle.components.map((part) =>
      "fixedUnitPriceCents" in part ? { ...part, fixedUnitPriceCents: prices[next++]! } : part,
    ),
  };
}

function applyBundlePrices(
  profile: Profile,
  overrides: ConvertOverlay["cartTransformPriceOverrides"],
  errors: string[],
  covered: MoneyCoverage,
): void {
  for (const [ref, entries] of sortedEntries(overrides)) {
    const path = `$overlay.cartTransformPriceOverrides.${ref}`;
    const target = resolveTarget(profile, ref, ["blocks"]);
    if (typeof target === "string") {
      errors.push(`${path}: ${target}`);
      continue;
    }
    const block = profile.blocks[target.index]!;
    const bundles = "cartTransformBundles" in block ? block.cartTransformBundles : undefined;
    if (!bundles || bundles.length === 0) {
      errors.push(`${path}: block "${block.key}" has no cartTransformBundles`);
      continue;
    }
    if (entries.length !== bundles.length) {
      errors.push(
        `${path}: expected ${bundles.length} entries for block "${block.key}", got ${entries.length}`,
      );
      continue;
    }
    const before = errors.length;
    const next = bundles.map((bundle, i) =>
      overrideBundlePrices(bundle, entries[i]!, `${path}.${i}`, errors),
    );
    if (errors.length > before) continue;
    profile.blocks[target.index] = { ...block, cartTransformBundles: next } as Block;
    covered.bundlePrices.add(`blocks:${block.key}`);
  }
}

function mergeCountries(
  existing: readonly string[] | undefined,
  countries: readonly string[],
  replace: boolean,
): string[] | undefined {
  if (replace) return [...new Set(countries)].toSorted(compareCodeUnits);
  if (existing === undefined || existing.length === 0) return existing ? [...existing] : undefined;
  return [...new Set([...existing, ...countries])].toSorted(compareCodeUnits);
}

/**
 * `replaceCountries: true` pins every country-targetable resource to exactly `countries`; otherwise `countries`
 * extend resources that already target countries, and untargeted (global) resources stay global.
 */
function applyTargeting(
  profile: Profile,
  targeting: NonNullable<ConvertOverlay["targetingOverrides"]>,
): void {
  const replace = targeting.replaceCountries === true;
  const merged = (existing: readonly string[] | undefined) =>
    mergeCountries(existing, targeting.countries, replace);

  if (profile.promoPlacements) {
    profile.promoPlacements = profile.promoPlacements.map((promo): Promo => {
      const countries = merged(promo.targeting?.countries);
      if (countries === undefined) return promo;
      return { ...promo, targeting: { ...promo.targeting, countries } } as Promo;
    });
  }
  profile.surveys = profile.surveys.map((survey) => {
    const countries = merged(survey.targetCountries);
    return countries === undefined ? survey : { ...survey, targetCountries: countries };
  });
  profile.landingPages = profile.landingPages.map((page) => {
    const countries = merged(page.targeting.countries);
    return countries === undefined
      ? page
      : { ...page, targeting: { ...page.targeting, countries } };
  });
}

type CopyEntry = z.infer<typeof CopyOverrideEntrySchema>;
type CopyField = keyof CopyEntry;

/** Field each copy slot writes on a resource; absent means the resource has no such copy. */
function copyFieldMap(
  domain: OverlayDomain,
  resource: Record<string, unknown>,
): Partial<Record<CopyField, string>> {
  if (domain === "blocks") {
    switch (resource["blockType"]) {
      case "upsell_offer":
      case "smart_cart_cross_sell":
        return { heading: "heading", ctaLabel: "ctaLabel" };
      case "smart_cart_addon":
        return { heading: "heading", body: "description", ctaLabel: "ctaLabel" };
      case "callout_banner":
        return { heading: "title", body: "body" };
      case "control_holdout":
        return { heading: "label" };
      case "smart_cart_progress_bar":
        return { tierLabels: "label", tierCompletedLabels: "completedLabel" };
      default:
        return {};
    }
  }
  if (domain === "promoPlacements") {
    return resource["kind"] === "promo_bar"
      ? { messages: "messages", ctaLabel: "ctaLabel" }
      : { heading: "heading", body: "body", ctaLabel: "ctaLabel" };
  }
  if (domain === "surveys") return { heading: "prompt" };
  if (domain === "landingPages") return { heading: "title" };
  return {};
}

function collectionOf(profile: Profile, domain: OverlayDomain): Array<Record<string, unknown>> {
  switch (domain) {
    case "rulesets":
      return profile.rulesets as unknown as Array<Record<string, unknown>>;
    case "blocks":
      return profile.blocks as unknown as Array<Record<string, unknown>>;
    case "promoPlacements":
      return (profile.promoPlacements ?? []) as unknown as Array<Record<string, unknown>>;
    case "surveys":
      return profile.surveys as unknown as Array<Record<string, unknown>>;
    case "experiments":
      return profile.experiments as unknown as Array<Record<string, unknown>>;
    case "landingPages":
      return profile.landingPages as unknown as Array<Record<string, unknown>>;
  }
}

function applyCopy(
  profile: Profile,
  overrides: ConvertOverlay["copyOverrides"],
  errors: string[],
): void {
  for (const [ref, entry] of sortedEntries(overrides)) {
    const path = `$overlay.copyOverrides.${ref}`;
    const target = resolveTarget(profile, ref, [
      "blocks",
      "promoPlacements",
      "surveys",
      "landingPages",
    ]);
    if (typeof target === "string") {
      errors.push(`${path}: ${target}`);
      continue;
    }
    const collection = collectionOf(profile, target.domain);
    const resource = { ...collection[target.index]! };
    const fields = copyFieldMap(target.domain, resource);
    for (const [slot, value] of Object.entries(entry) as Array<[CopyField, CopyEntry[CopyField]]>) {
      if (value === undefined) continue;
      const field = fields[slot];
      if (field === undefined) {
        errors.push(`${path}.${slot}: ${target.domain} "${target.key}" has no ${slot} copy`);
        continue;
      }
      if (slot === "tierLabels" || slot === "tierCompletedLabels") {
        const labels = value as string[];
        const tiers = (resource["tiers"] as Array<Record<string, unknown>>).map((t) => ({ ...t }));
        if (labels.length !== tiers.length) {
          errors.push(`${path}.${slot}: expected ${tiers.length} labels, got ${labels.length}`);
          continue;
        }
        ascendingTierOrder(tiers as Array<{ thresholdCents: number }>).forEach((tierIndex, i) => {
          tiers[tierIndex]![field] = labels[i]!;
        });
        resource["tiers"] = tiers;
      } else {
        resource[field] = Array.isArray(value) ? [...value] : value;
      }
    }
    collection[target.index] = resource;
  }
}

function applyEnableFlags(
  profile: Profile,
  flags: ConvertOverlay["enableFlags"],
  errors: string[],
): void {
  for (const [ref, enabled] of sortedEntries(flags)) {
    const path = `$overlay.enableFlags.${ref}`;
    const target = resolveTarget(profile, ref, OVERLAY_DOMAINS);
    if (typeof target === "string") {
      errors.push(`${path}: ${target}`);
      continue;
    }
    const collection = collectionOf(profile, target.domain);
    const resource = collection[target.index]!;
    if (target.domain === "experiments") {
      const status = resource["status"];
      if (status === "concluded" || status === "archived") {
        errors.push(
          `${path}: experiment "${target.key}" is ${String(status)} and cannot be toggled`,
        );
        continue;
      }
      collection[target.index] = { ...resource, status: enabled ? "running" : "paused" };
    } else {
      collection[target.index] = { ...resource, enabled };
    }
  }
}

/**
 * Compiles `baseProfile` + `overlay` into one validated, canonical profile, its digest, and its
 * `archway.convert.config.v1` envelope. Pure and deterministic; never mutates its inputs.
 */
export function resolveProfileOverlay(
  baseProfile: unknown,
  overlay: unknown,
): ResolveOverlayResult {
  const overlayKeyOf = (): string | null => {
    const key = (overlay as { overlayKey?: unknown } | null)?.overlayKey;
    return typeof key === "string" && OVERLAY_KEY_RE.test(key) ? key : null;
  };
  const base = parseConvertProfile(baseProfile);
  if (!base.ok) {
    return { ok: false, overlayKey: overlayKeyOf(), errors: base.errors.map((e) => `base: ${e}`) };
  }
  const parsedOverlay = parseConvertOverlay(overlay);
  if (!parsedOverlay.ok)
    return { ok: false, overlayKey: overlayKeyOf(), errors: parsedOverlay.errors };
  const spec = parsedOverlay.value;
  const fail = (errors: readonly string[]): ResolveOverlayResult => ({
    ok: false,
    overlayKey: spec.overlayKey,
    errors: [...new Set(errors)],
  });

  const profile = structuredClone(canonicalizeProfile(base.value));
  const errors: string[] = [];
  if (spec.host) applyHost(profile, spec.host);
  // Monetary overrides first, so a currency switch sees the market's own amounts.
  const covered: MoneyCoverage = {
    thresholds: new Set(),
    tierDiscounts: new Set(),
    bundlePrices: new Set(),
    quantityBreaks: new Set(),
    monetaryPaths: new Set(),
  };
  const sourceCurrency = sourceCurrencyOf(profile);
  applyThresholds(profile, spec.thresholdOverrides, errors, covered);
  applyBundlePrices(profile, spec.cartTransformPriceOverrides, errors, covered);
  applyQuantityBreaks(profile, spec.quantityBreakOverrides, errors, covered);
  applyMonetaryOverrides(profile, spec.monetaryOverrides, errors, covered);
  if (spec.currencyCode !== undefined) {
    auditMonetaryFields(profile, sourceCurrency, spec.currencyCode, covered, errors);
    applyCurrency(profile, spec.currencyCode, covered, errors);
  }
  if (spec.targetingOverrides) applyTargeting(profile, spec.targetingOverrides);
  applyCopy(profile, spec.copyOverrides, errors);
  applyEnableFlags(profile, spec.enableFlags, errors);
  if (errors.length > 0) return fail(errors);

  const compiled = parseConvertProfile(profile);
  if (!compiled.ok) return fail(compiled.errors.map((e) => `(after overlay) ${e}`));
  const canonical = canonicalizeProfile(compiled.value);
  const envelopeV1 = toConvertConfigV1(canonical);
  const check = validateConvertConfigV1(envelopeV1);
  if (!check.valid) return fail(check.errors.map((e) => `(envelope) ${e}`));
  return {
    ok: true,
    overlayKey: spec.overlayKey,
    profile: canonical,
    digest: computeProfileDigest(canonical),
    envelopeV1,
  };
}

export interface OverlayMatrixTarget {
  readonly storeKey: string;
  readonly overlay: unknown;
  /** The store's live profile, when known; omitted means a first deploy. */
  readonly currentProfile?: unknown;
}

export type OverlayMatrixEntry =
  | {
      readonly storeKey: string;
      readonly ok: true;
      readonly overlayKey: string;
      readonly digest: string;
      readonly profile: ConvertProfile;
      readonly envelopeV1: ConvertConfigDocumentV1;
      readonly plan: ProfileDiffPlan;
    }
  | {
      readonly storeKey: string;
      readonly ok: false;
      readonly overlayKey: string | null;
      readonly errors: readonly string[];
    };

export interface OverlayMatrixPlan {
  readonly ok: boolean;
  readonly baseDigest: string | null;
  readonly errors: readonly string[];
  readonly summary: {
    readonly stores: number;
    readonly compiled: number;
    readonly failed: number;
    readonly withChanges: number;
  };
  /** One entry per target, ordered by storeKey. */
  readonly entries: readonly OverlayMatrixEntry[];
}

const STORE_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

/**
 * Dry-run matrix: compiles every store's overlay against one base and plans each store's diff against its
 * current profile. Nothing is applied. The whole matrix is `ok` only when every store compiles.
 */
export function planOverlayMatrix(
  baseProfile: unknown,
  targets: readonly OverlayMatrixTarget[],
): OverlayMatrixPlan {
  const errors: string[] = [];
  const base = parseConvertProfile(baseProfile);
  if (!base.ok) errors.push(...base.errors.map((e) => `base: ${e}`));
  const seen = new Set<string>();
  for (const target of targets) {
    if (!STORE_KEY_RE.test(target.storeKey)) {
      errors.push(`storeKey "${target.storeKey}": must be a lowercase slug`);
    } else if (seen.has(target.storeKey)) {
      errors.push(`storeKey "${target.storeKey}": duplicate store`);
    }
    seen.add(target.storeKey);
  }
  if (errors.length > 0 || !base.ok) {
    return {
      ok: false,
      baseDigest: base.ok ? computeProfileDigest(base.value) : null,
      errors,
      summary: { stores: targets.length, compiled: 0, failed: targets.length, withChanges: 0 },
      entries: [],
    };
  }

  const entries = targets
    .toSorted((a, b) => compareCodeUnits(a.storeKey, b.storeKey))
    .map((target): OverlayMatrixEntry => {
      const resolved = resolveProfileOverlay(base.value, target.overlay);
      if (!resolved.ok) {
        return {
          storeKey: target.storeKey,
          ok: false,
          overlayKey: resolved.overlayKey,
          errors: resolved.errors,
        };
      }
      let current: ConvertProfile | null = null;
      if (target.currentProfile !== undefined && target.currentProfile !== null) {
        const parsed = parseConvertProfile(target.currentProfile);
        if (!parsed.ok) {
          return {
            storeKey: target.storeKey,
            ok: false,
            overlayKey: resolved.overlayKey,
            errors: parsed.errors.map((e) => `currentProfile: ${e}`),
          };
        }
        current = parsed.value;
      }
      return {
        storeKey: target.storeKey,
        ok: true,
        overlayKey: resolved.overlayKey,
        digest: resolved.digest,
        profile: resolved.profile,
        envelopeV1: resolved.envelopeV1,
        plan: planProfileDiff(current, resolved.profile),
      };
    });

  const compiled = entries.filter((e) => e.ok).length;
  return {
    ok: compiled === entries.length,
    baseDigest: computeProfileDigest(base.value),
    errors: [],
    summary: {
      stores: entries.length,
      compiled,
      failed: entries.length - compiled,
      withChanges: entries.filter((e) => e.ok && e.plan.hasChanges).length,
    },
    entries,
  };
}
