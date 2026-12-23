import { z } from "zod";
import { BlockSchema, RulesetSchema } from "../schema.ts";
import {
  auditRawExport,
  countryList,
  currencyOf,
  finishImport,
  ImportContext,
  ImportInputError,
  inputIssues,
  inRange,
  keepValid,
  safeLabel,
  toMinorUnits,
  type ActionInput,
  type BlockInput,
  type ConditionInput,
  type ImportMigrationResult,
  type ImportOptions,
  type RuleInput,
  type RulesetInput,
} from "./core.ts";

const Money = z.union([
  z.number().nonnegative(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/)
    .transform(Number),
]);
const Id = z.union([z.string().min(1), z.number().int()]).transform(String);
const Ids = z.array(Id).optional();

const TierSchema = z.looseObject({
  type: z.string(),
  minimum: Money,
  label: z.string().optional(),
  completedLabel: z.string().optional(),
  percentage: z.number().optional(),
  amount: Money.optional(),
  variantId: Id.optional(),
});

const ConditionSchema = z.looseObject({
  type: z.string(),
  operator: z.string().optional(),
  value: z.unknown().optional(),
  values: z.array(z.unknown()).optional(),
  param: z.string().optional(),
});

const OutputSchema = z.looseObject({
  type: z.string(),
  productIds: Ids,
  variantIds: Ids,
  collectionId: Id.optional(),
  limit: z.number().int().optional(),
  discountPercent: z.number().optional(),
});

const DataSourceSchema = z.looseObject({
  id: Id,
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  rules: z
    .array(
      z.looseObject({
        name: z.string().optional(),
        match: z.enum(["all", "any"]).optional(),
        conditions: z.array(ConditionSchema).default([]),
        output: OutputSchema,
      }),
    )
    .default([]),
  fallback: OutputSchema.optional(),
  limit: z.number().int().optional(),
});

const StepSchema = z.looseObject({
  id: Id,
  heading: z.string().optional(),
  subheading: z.string().optional(),
  variantId: Id.optional(),
  dataSourceId: Id.optional(),
  discountPercent: z.number().optional(),
  timerSeconds: z.number().int().optional(),
  onAccept: Id.optional(),
  onDecline: Id.optional(),
});

const WidgetSchema = z.looseObject({
  id: Id,
  type: z.string(),
  enabled: z.boolean().optional(),
  title: z.string().optional(),
  ctaText: z.string().optional(),
  dataSourceId: Id.optional(),
  limit: z.number().int().optional(),
  steps: z.array(StepSchema).optional(),
});

const RebuyExportSchema = z.looseObject({
  shop: z
    .looseObject({ domain: z.string().optional(), currency: z.string().optional() })
    .optional(),
  smartCart: z
    .looseObject({
      enabled: z.boolean().optional(),
      tiers: z.array(TierSchema).default([]),
      excludedTags: z.array(z.string()).optional(),
      excludedVariantIds: Ids,
    })
    .optional(),
  dataSources: z.array(DataSourceSchema).default([]),
  widgets: z.array(WidgetSchema).default([]),
  smartSearch: z.unknown().optional(),
  smartCollections: z.unknown().optional(),
  monetize: z.unknown().optional(),
});

type RebuyExport = z.output<typeof RebuyExportSchema>;
type RebuyOutput = z.output<typeof OutputSchema>;
type RebuyCondition = z.output<typeof ConditionSchema>;

const TIER_REWARDS = {
  free_shipping: "free_shipping",
  shipping: "free_shipping",
  percentage: "percent_discount",
  percent_off: "percent_discount",
  fixed_amount: "fixed_discount",
  amount_off: "fixed_discount",
  product: "free_gift",
  free_gift: "free_gift",
} as const;

const UNMAPPED_SECTIONS = [
  ["smartSearch", "Rebuy Smart Search", "Convert does not run storefront search"],
  ["smartCollections", "Rebuy Smart Collections", "Convert does not sort or build collections"],
  ["monetize", "Rebuy Monetize", "Convert does not sell third-party ad placements"],
] as const;

/** Maps a Rebuy export (Smart Cart, Data Sources, widgets) to a Convert profile plus a migration gap report. */
export function importRebuyExport(
  raw: unknown,
  options: ImportOptions = {},
): ImportMigrationResult {
  const parsed = RebuyExportSchema.safeParse(raw);
  if (!parsed.success) throw new ImportInputError("rebuy", inputIssues(parsed.error));
  const data = parsed.data;
  const ctx = new ImportContext("rebuy", "rebuy");
  auditRawExport(ctx, raw);
  const currencyCode = currencyOf("rebuy", data.shop?.currency, options);

  const rulesets: RulesetInput[] = [];
  const rulesetBySource = new Map<string, string>();
  data.dataSources.forEach((source, i) => {
    const at = `$.dataSources[${i}]`;
    const ruleset = keepValid(ctx, RulesetSchema, mapDataSource(ctx, source, at, currencyCode), at);
    if (!ruleset) return;
    rulesets.push(ruleset);
    rulesetBySource.set(source.id, ruleset.id);
  });

  const blocks: BlockInput[] = [];
  const progress = mapSmartCart(ctx, data.smartCart, currencyCode);
  if (progress && keepValid(ctx, BlockSchema, progress, "$.smartCart")) blocks.push(progress);
  data.widgets.forEach((widget, i) => {
    const at = `$.widgets[${i}]`;
    const block = mapWidget(ctx, widget, at, rulesetBySource);
    if (block && keepValid(ctx, BlockSchema, block, at)) blocks.push(block);
  });

  for (const [field, feature, detail] of UNMAPPED_SECTIONS) {
    if (data[field] !== undefined && data[field] !== null)
      ctx.unmapped(feature, `$.${field}`, detail);
  }

  return finishImport(
    ctx,
    { rulesets, blocks, surveys: [], promoPlacements: [] },
    options,
    data.shop?.domain,
  );
}

function mapSmartCart(
  ctx: ImportContext,
  cart: RebuyExport["smartCart"],
  currencyCode: string,
): BlockInput | undefined {
  if (!cart || cart.tiers.length === 0) return undefined;
  const seen = new Set<number>();
  const tiers = cart.tiers
    .toSorted((a, b) => a.minimum - b.minimum)
    .flatMap((tier) => {
      const path = `$.smartCart.tiers[${cart.tiers.indexOf(tier)}]`;
      const rewardType = TIER_REWARDS[tier.type as keyof typeof TIER_REWARDS];
      const thresholdCents = toMinorUnits(tier.minimum, currencyCode);
      if (!rewardType) {
        ctx.warn(
          "dropped",
          path,
          `Smart Cart tier type "${safeLabel(tier.type)}" is not supported`,
        );
        return [];
      }
      if (thresholdCents < 1 || seen.has(thresholdCents)) {
        ctx.warn("dropped", path, "Tier threshold must be positive and unique");
        return [];
      }
      if (rewardType === "free_gift" && tier.variantId === undefined) {
        ctx.warn("dropped", path, "Free gift tier has no variantId");
        return [];
      }
      if (rewardType === "percent_discount" && !inRange(tier.percentage, 1, 100)) {
        ctx.warn("dropped", path, "Percent tier needs a percentage from 1 to 100");
        return [];
      }
      if (rewardType === "fixed_discount" && !(tier.amount && tier.amount > 0)) {
        ctx.warn("dropped", path, "Amount tier needs a positive amount");
        return [];
      }
      seen.add(thresholdCents);
      const completedLabel = ctx.text(tier.completedLabel, `${path}.completedLabel`, 80);
      return [
        {
          thresholdCents,
          rewardType,
          label: ctx.text(tier.label, `${path}.label`, 80, defaultTierLabel(rewardType)),
          ...(completedLabel ? { completedLabel } : {}),
          ...(rewardType === "free_gift" ? { giftVariantId: tier.variantId } : {}),
          ...(rewardType === "percent_discount" ? { discountPercent: tier.percentage } : {}),
          ...(rewardType === "fixed_discount"
            ? { discountCents: toMinorUnits(tier.amount ?? 0, currencyCode) }
            : {}),
        },
      ];
    });
  if (tiers.length > 5) {
    ctx.warn("dropped", "$.smartCart.tiers", `Kept the first 5 of ${tiers.length} tiers`);
  }
  if (tiers.length === 0) return undefined;
  return {
    key: ctx.key("block", "smart-cart-progress"),
    blockType: "smart_cart_progress_bar",
    surface: "cart",
    slot: "cart_drawer_header",
    enabled: cart.enabled ?? true,
    currencyCode,
    tiers: tiers.slice(0, 5),
    ...(cart.excludedTags?.length ? { excludedTags: cart.excludedTags.slice(0, 200) } : {}),
    ...(cart.excludedVariantIds?.length
      ? { excludedVariantIds: cart.excludedVariantIds.slice(0, 200) }
      : {}),
  };
}

function defaultTierLabel(reward: string): string {
  return reward === "free_shipping" ? "Free shipping unlocked" : "Reward unlocked";
}

function mapDataSource(
  ctx: ImportContext,
  source: z.output<typeof DataSourceSchema>,
  path: string,
  currencyCode: string,
): RulesetInput {
  const rules: RuleInput[] = [];
  let usesAi = false;
  const ruleIds = new ImportContext("rebuy", "rule");
  source.rules.forEach((rule, r) => {
    const rulePath = `${path}.rules[${r}]`;
    const conditions = rule.conditions.map((c, k) =>
      mapCondition(ctx, c, `${rulePath}.conditions[${k}]`, currencyCode),
    );
    if (conditions.some((c) => c === undefined)) {
      // Dropping one condition would widen the rule, so the whole rule goes.
      ctx.warn("dropped", rulePath, "Rule skipped because one of its conditions is not supported");
      return;
    }
    const action = mapOutput(ctx, rule.output, `${rulePath}.output`);
    if (!action) return;
    usesAi ||= action.type === "copurchase";
    const name = ctx.text(rule.name, `${rulePath}.name`, 120);
    rules.push({
      id: ruleIds.key("rule", rule.name ?? `rule-${r + 1}`),
      ...(name ? { name } : {}),
      priority: (source.rules.length - r) * 10,
      match: rule.match ?? "all",
      conditions: conditions as ConditionInput[],
      action,
      stopOnMatch: true,
    });
  });
  const fallbackAction = source.fallback
    ? mapOutput(ctx, source.fallback, `${path}.fallback`)
    : undefined;
  if (usesAi && !fallbackAction) {
    ctx.warn(
      "approximated",
      `${path}.fallback`,
      "AI recommendations map to co-purchase data, which is empty for new stores; add a fallback product list",
    );
  }
  return {
    id: ctx.key("ruleset", source.name ?? source.id),
    name: ctx.text(source.name, `${path}.name`, 120, `Rebuy data source ${source.id}`),
    enabled: source.enabled ?? true,
    ...(inRange(source.limit, 1, 24) ? { maxResults: source.limit } : {}),
    rules,
    ...(fallbackAction ? { fallbackAction } : {}),
  };
}

function mapOutput(ctx: ImportContext, output: RebuyOutput, path: string): ActionInput | undefined {
  const limit = inRange(output.limit, 1, 24) ? { limit: output.limit } : {};
  switch (output.type) {
    case "products":
    case "variants": {
      const variantIds = output.variantIds ?? [];
      if (variantIds.length === 0) {
        ctx.warn(
          "dropped",
          path,
          "Product output needs variantIds; product-level ids cannot be offered",
        );
        return undefined;
      }
      const discount = inRange(output.discountPercent, 0, 100)
        ? { discountPercent: output.discountPercent }
        : {};
      return { type: "static_variants", variantIds, excludeInCart: true, ...discount };
    }
    case "collection":
      if (output.collectionId === undefined) {
        ctx.warn("dropped", path, "Collection output has no collectionId");
        return undefined;
      }
      return {
        type: "collection_filter",
        collectionId: output.collectionId,
        sortBy: "bestselling",
        excludeInCart: true,
        ...limit,
      };
    case "ai":
    case "rebuy_ai":
    case "copurchase":
    case "bought_together":
      ctx.warn(
        "approximated",
        path,
        "Rebuy AI recommendations become deterministic co-purchase recommendations",
      );
      return { type: "copurchase", source: "cart_products", excludeInCart: true, ...limit };
    case "none":
      return { type: "no_products" };
    default:
      ctx.warn("dropped", path, `Output type "${safeLabel(output.type)}" is not supported`);
      return undefined;
  }
}

function mapCondition(
  ctx: ImportContext,
  c: RebuyCondition,
  path: string,
  currencyCode: string,
): ConditionInput | undefined {
  const strings = stringValues(c);
  const set = setOperator(c.operator);
  switch (c.type) {
    case "cart_subtotal": {
      const range = centsRange(c, currencyCode);
      if (!range) break;
      return { type: "cart_subtotal", ...range };
    }
    case "cart_item_count":
    case "cart_quantity": {
      const range = numberRange(c);
      if (!range) break;
      return { type: "cart_line_count", mode: "total_quantity", ...range };
    }
    case "cart_has_tag":
    case "product_tag":
      if (strings.length === 0 || !set) break;
      return { type: "cart_contains_tag", operator: set, tags: strings };
    case "cart_has_product":
    case "product":
      if (strings.length === 0 || !set) break;
      return { type: "cart_contains_product", operator: set, productIds: strings };
    case "cart_has_variant":
    case "variant":
      if (strings.length === 0 || !set) break;
      return { type: "cart_contains_variant", operator: set, variantIds: strings };
    case "cart_has_collection":
    case "collection":
      if (strings.length === 0 || !set) break;
      return { type: "cart_contains_collection", operator: set, collectionIds: strings };
    case "customer_tag":
      if (strings.length === 0 || !set) break;
      return { type: "customer_tag", operator: set, tags: strings };
    case "customer_order_count": {
      const range = numberRange(c);
      if (!range) break;
      return { type: "customer_order_count", ...range };
    }
    case "country": {
      const countries = countryList(strings);
      if (!countries) break;
      return {
        type: "country_code",
        operator: c.operator === "not_in" || c.operator === "none" ? "not_in" : "in",
        countries,
      };
    }
    case "utm": {
      const param = `utm_${(c.param ?? "").replace(/^utm_/, "")}`;
      const op = c.operator ?? "equals";
      if (!UTM_PARAMS.has(param) || strings.length === 0) break;
      if (op === "in" || strings.length > 1) {
        return { type: "utm_param", param: param as UtmParam, operator: "in", values: strings };
      }
      if (op !== "equals" && op !== "contains" && op !== "not_equals") break;
      return { type: "utm_param", param: param as UtmParam, operator: op, value: strings[0]! };
    }
  }
  ctx.warn(
    "unsupported",
    path,
    `Condition "${safeLabel(c.type)}" cannot be expressed in Convert rules`,
  );
  return undefined;
}

const UTM_PARAMS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]);
type UtmParam = "utm_source" | "utm_medium" | "utm_campaign" | "utm_term" | "utm_content";

function stringValues(c: RebuyCondition): string[] {
  const raw = c.values ?? (c.value === undefined ? [] : [c.value]);
  return raw
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .map((v) => String(v).trim())
    .filter(Boolean);
}

function setOperator(op: string | undefined): "any" | "all" | "none" | undefined {
  switch (op ?? "any") {
    case "any":
    case "in":
    case "contains":
    case "equals":
      return "any";
    case "all":
      return "all";
    case "none":
    case "not_in":
    case "not_contains":
      return "none";
    default:
      return undefined;
  }
}

function numbers(c: RebuyCondition): number[] {
  const raw = c.values ?? [c.value];
  return raw
    .map((v) => (typeof v === "string" ? Number(v) : v))
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
}

/** Rebuy compares major units; `greater_than 50` means at least 50.01. */
function centsRange(
  c: RebuyCondition,
  currencyCode: string,
): { minCents?: number; maxCents?: number } | undefined {
  const range = rangeOf(
    c.operator,
    numbers(c).map((major) => toMinorUnits(major, currencyCode)),
  );
  return (
    range && {
      ...(range.min !== undefined ? { minCents: range.min } : {}),
      ...(range.max !== undefined ? { maxCents: range.max } : {}),
    }
  );
}

function numberRange(c: RebuyCondition): { min?: number; max?: number } | undefined {
  const values = numbers(c);
  if (values.some((v) => !Number.isInteger(v))) return undefined;
  return rangeOf(c.operator, values);
}

function rangeOf(op: string | undefined, v: number[]): { min?: number; max?: number } | undefined {
  const [a, b] = v;
  if (a === undefined) return undefined;
  switch (op) {
    case "greater_than":
      return { min: a + 1 };
    case "greater_than_or_equal":
    case "at_least":
      return { min: a };
    case "less_than":
      return a === 0 ? undefined : { max: a - 1 };
    case "less_than_or_equal":
    case "at_most":
      return { max: a };
    case "between":
      return b === undefined || b < a ? undefined : { min: a, max: b };
    case "equals":
      return { min: a, max: a };
    default:
      return undefined;
  }
}

const WIDGET_SLOTS = {
  cart_cross_sell: {
    blockType: "smart_cart_cross_sell",
    surface: "cart",
    slot: "cart_drawer_footer",
    max: 6,
  },
  checkout_upsell: {
    blockType: "upsell_offer",
    surface: "checkout",
    slot: "after_order_summary",
    max: 3,
  },
  thank_you_upsell: {
    blockType: "upsell_offer",
    surface: "thank_you",
    slot: "thank_you_after_details",
    max: 3,
  },
} as const;

function mapWidget(
  ctx: ImportContext,
  widget: z.output<typeof WidgetSchema>,
  path: string,
  rulesetBySource: ReadonlyMap<string, string>,
): BlockInput | undefined {
  const enabled = widget.enabled ?? true;
  if (widget.type === "post_purchase") return mapPostPurchase(ctx, widget, path, rulesetBySource);
  const shape = WIDGET_SLOTS[widget.type as keyof typeof WIDGET_SLOTS];
  if (!shape) {
    ctx.unmapped(`Rebuy ${safeLabel(widget.type)} widget`, path, "no matching Convert surface");
    return undefined;
  }
  const rulesetKey = widget.dataSourceId && rulesetBySource.get(widget.dataSourceId);
  if (!rulesetKey) {
    ctx.warn("dropped", path, "Widget has no data source that was imported");
    return undefined;
  }
  const common = {
    key: ctx.key("block", widget.type, widget.id),
    surface: shape.surface,
    slot: shape.slot,
    enabled,
    rulesetKey,
    heading: ctx.text(widget.title, `${path}.title`, 120, "You may also like"),
    ctaLabel: ctx.text(widget.ctaText, `${path}.ctaText`, 40, "Add"),
    maxItems: Math.min(Math.max(widget.limit ?? 3, 1), shape.max),
  };
  if ((widget.limit ?? 0) > shape.max) {
    ctx.warn("approximated", `${path}.limit`, `Item limit capped at ${shape.max}`);
  }
  return shape.blockType === "smart_cart_cross_sell"
    ? { ...common, blockType: "smart_cart_cross_sell", surface: "cart" }
    : { ...common, blockType: "upsell_offer", surface: shape.surface };
}

function mapPostPurchase(
  ctx: ImportContext,
  widget: z.output<typeof WidgetSchema>,
  path: string,
  rulesetBySource: ReadonlyMap<string, string>,
): BlockInput | undefined {
  const stepKeys = new ImportContext("rebuy", "step");
  const keyOf = new Map<string, string>();
  const source = widget.steps ?? [];
  if (source.length > 5) {
    ctx.warn("dropped", `${path}.steps`, `Kept the first 5 of ${source.length} funnel steps`);
  }
  const kept = source.slice(0, 5).flatMap((step, s) => {
    const rulesetKey = step.dataSourceId && rulesetBySource.get(step.dataSourceId);
    if (!rulesetKey && step.variantId === undefined) {
      ctx.warn(
        "dropped",
        `${path}.steps[${s}]`,
        "Funnel step has no product or imported data source",
      );
      return [];
    }
    keyOf.set(step.id, stepKeys.key("step", step.id));
    return [{ step, s, rulesetKey }];
  });
  if (kept.length === 0) return undefined;
  const next = (id: string | undefined, at: string) => {
    if (id === undefined) return undefined;
    const key = keyOf.get(id);
    if (!key) ctx.warn("dropped", at, "Funnel link points at a step that was not imported");
    return key;
  };
  const steps = kept.map(({ step, s, rulesetKey }) => {
    const at = `${path}.steps[${s}]`;
    const subheading = ctx.text(step.subheading, `${at}.subheading`, 240);
    const accept = next(step.onAccept, `${at}.onAccept`);
    const decline = next(step.onDecline, `${at}.onDecline`);
    return {
      stepKey: keyOf.get(step.id)!,
      heading: ctx.text(step.heading, `${at}.heading`, 140, "A special offer for you"),
      ...(subheading ? { subheading } : {}),
      ...(rulesetKey ? { rulesetKey } : {}),
      ...(step.variantId !== undefined ? { variantId: step.variantId } : {}),
      ...(inRange(step.discountPercent, 0, 100) ? { discountPercent: step.discountPercent } : {}),
      ...(inRange(step.timerSeconds, 0, 3600) ? { timerSeconds: step.timerSeconds } : {}),
      ...(accept ? { acceptNextStepKey: accept } : {}),
      ...(decline ? { declineNextStepKey: decline } : {}),
    };
  });
  return {
    key: ctx.key("block", "post-purchase", widget.id),
    blockType: "post_purchase_funnel",
    surface: "post_purchase",
    slot: "post_purchase",
    enabled: widget.enabled ?? true,
    steps,
  };
}
