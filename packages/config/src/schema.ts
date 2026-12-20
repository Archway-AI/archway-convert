import { z } from "zod";
import {
  validateExperimentVariants,
  validateRulesetAst,
  type Condition,
  type Ruleset,
} from "@archwayai/convert-rules-engine";

export const SCHEMA_VERSION = "1.0.0" as const;

const KEY_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const OVERLAY_KEY_RE = /^[a-z_][a-z0-9_.-]{0,127}$/;
const PAGE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHOP_ID_RE = /^[0-9]{1,20}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const ISO_COUNTRY_RE = /^[A-Z]{2}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
/** A secret reference URI. `..` is rejected so a reference can never climb out of its scope. */
export const SECRET_SLOT_REF_RE =
  /^(?:doppler|vault|kms|aws-sm|gcp-sm|env|slot|custody|connect):(?!.*\.\.)[A-Za-z0-9._:/-]+$/;

/**
 * A lowercase public DNS hostname: two or more labels, a TLD that starts with a letter (so no IPv4 literal), and no
 * scheme, port, path, userinfo or whitespace. Each label ends at a literal dot, so matching is linear.
 */
const PUBLIC_HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NON_PUBLIC_TLDS = new Set(["localhost", "local", "internal"]);
const SHOPIFY_SHOP_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const BINDING_KEY_UNSAFE_RE = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;

/** A `..` path segment, the only dot form that can climb out of its own namespace. */
const DOT_SEGMENT_RE = /(?:^|\/)\.\.(?:\/|$)/;
const ROUTE_UNSAFE_RE = /["'<>\\]|%2f/i;

/**
 * An in-app route the storefront navigates to. Quotes and angle brackets would break out of a rendered attribute,
 * `%2f` and `\` smuggle a path separator past the leading-slash check, and `..` climbs above the entry route.
 */
function isSafeRoutePath(route: string): boolean {
  if (BINDING_KEY_UNSAFE_RE.test(route) || ROUTE_UNSAFE_RE.test(route)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(route);
  } catch {
    return false;
  }
  return (
    !BINDING_KEY_UNSAFE_RE.test(decoded) &&
    !ROUTE_UNSAFE_RE.test(decoded) &&
    !DOT_SEGMENT_RE.test(route) &&
    !DOT_SEGMENT_RE.test(decoded)
  );
}

export const LineAttributeSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(128)
      .refine((v) => !CONTROL_CHARS_RE.test(v), "Attribute keys cannot contain control characters"),
    value: z
      .string()
      .max(512)
      .refine(
        (v) => !CONTROL_CHARS_RE.test(v),
        "Attribute values cannot contain control characters",
      ),
  })
  .strict();

const SetOperatorSchema = z.enum(["any", "all", "none"]);
const StringOperatorSchema = z.enum([
  "exists",
  "not_exists",
  "equals",
  "not_equals",
  "contains",
  "in",
]);
const LineAttributeScopeSchema = z.enum(["any_line", "all_lines", "no_line"]);
const UtmParamKeySchema = z.enum([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "ref",
  "path",
]);

const ScopeFields = {
  requiredTag: z.string().min(1).optional(),
  requiredCollectionId: z.string().min(1).optional(),
};
const CentsRange = {
  minCents: z.int().nonnegative().optional(),
  maxCents: z.int().nonnegative().optional(),
};
const InstantSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const MetafieldName = LineAttributeSchema.shape.key.refine(
  (v) => v.trim().length > 0 && !BINDING_KEY_UNSAFE_RE.test(v) && !FORBIDDEN_KEY_PATTERN.test(v),
  "Metafield namespace/key must be nonblank safe text without secret-bearing names",
);
const MetafieldFields = { namespace: MetafieldName, key: MetafieldName };
export const ProductMetafieldSchema = z.strictObject({
  ...MetafieldFields,
  value: z
    .string()
    .max(4096)
    .refine(
      (v) => !CONTROL_CHARS_RE.test(v) && scanForSecretsOrPii(v).length === 0,
      "Metafield values cannot contain control characters, secrets, or PII",
    ),
  type: z
    .string()
    .min(1)
    .max(128)
    .refine((v) => !BINDING_KEY_UNSAFE_RE.test(v), "Metafield type must be safe text")
    .optional(),
});
export const ProductSignalFields = {
  metafields: z.array(ProductMetafieldSchema).max(50).optional(),
  inventoryQuantity: z.int().nonnegative().nullable().optional(),
};

const MAX_RECORD_ENTRIES = 50;

/**
 * Check raw keys first because z.record drops __proto__ during parsing. `prototype` is named explicitly because it is
 * the one dangerous key that is not an own property of `Object.prototype`.
 */
function guardRawRecordKeys(raw: unknown, ctx: z.RefinementCtx): unknown {
  if (raw && typeof raw === "object") {
    const keys = Object.keys(raw);
    if (
      keys.length > MAX_RECORD_ENTRIES ||
      keys.some((k) => k === "prototype" || Object.hasOwn(Object.prototype, k))
    ) {
      ctx.addIssue({
        code: "custom",
        message: `Expected at most ${MAX_RECORD_ENTRIES} entries without prototype keys`,
      });
    }
  }
  return raw;
}

function boundedRecord(value: z.ZodString) {
  return z.preprocess(
    guardRawRecordKeys,
    z.record(z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/), value),
  );
}
export const EvaluationMetadataSchema = boundedRecord(z.string().max(256)).refine(
  (value) => scanForSecretsOrPii(value).length === 0,
);

const LeafConditionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("product_metafield"),
    ...MetafieldFields,
    operator: StringOperatorSchema,
    value: z.string().optional(),
    values: z.array(z.string()).optional(),
    scope: LineAttributeScopeSchema.optional(),
  }),
  z
    .strictObject({
      type: z.literal("inventory_level"),
      variantIds: z.array(z.string().min(1)).min(1).max(200).optional(),
      min: z.int().nonnegative().optional(),
      max: z.int().nonnegative().optional(),
      scope: z.enum(["any_matching", "all_matching"]).optional(),
    })
    .refine(
      ({ min, max }) => min !== undefined || max !== undefined,
      "inventory_level requires min or max",
    )
    .refine(
      ({ min, max }) => min === undefined || max === undefined || min <= max,
      "min must not exceed max",
    ),
  z
    .strictObject({
      type: z.literal("date_window"),
      afterIso: InstantSchema.optional(),
      beforeIso: InstantSchema.optional(),
    })
    .refine(({ afterIso, beforeIso }) => {
      if (!afterIso || !beforeIso) return Boolean(afterIso || beforeIso);
      return Date.parse(afterIso) < Date.parse(beforeIso);
    }, "date_window requires at least one bound and an increasing interval"),
  z.strictObject({
    type: z.literal("cart_attribute"),
    key: LineAttributeSchema.shape.key,
    operator: StringOperatorSchema,
    value: z.string().optional(),
    values: z.array(z.string()).optional(),
  }),
  z.strictObject({
    type: z.literal("discount_code"),
    operator: z.enum(["in", "not_in", "exists", "not_exists"]),
    codes: z.array(z.string().min(1)).optional(),
  }),
  z.strictObject({ type: z.literal("customer_total_spent"), ...CentsRange }),
  z.strictObject({ type: z.literal("scoped_cart_subtotal"), ...ScopeFields, ...CentsRange }),
  z.strictObject({
    type: z.literal("scoped_cart_quantity"),
    ...ScopeFields,
    min: z.int().nonnegative().optional(),
    max: z.int().nonnegative().optional(),
  }),
  z
    .object({
      type: z.literal("cart_contains_product"),
      operator: SetOperatorSchema,
      productIds: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("cart_contains_variant"),
      operator: SetOperatorSchema,
      variantIds: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("cart_contains_collection"),
      operator: SetOperatorSchema,
      collectionIds: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("cart_contains_tag"),
      operator: SetOperatorSchema,
      tags: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("cart_contains_sku"),
      operator: SetOperatorSchema,
      skus: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("cart_subtotal"),
      ...CentsRange,
    })
    .strict(),
  z
    .object({
      type: z.literal("cart_line_count"),
      min: z.number().int().min(0).optional(),
      max: z.number().int().min(0).optional(),
      mode: z.enum(["distinct_lines", "total_quantity"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("line_attribute"),
      key: safeText(128),
      operator: StringOperatorSchema,
      value: z.string().optional(),
      values: z.array(z.string()).optional(),
      scope: LineAttributeScopeSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("customer_tag"),
      operator: SetOperatorSchema,
      tags: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("customer_subscriber"),
      isSubscriber: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal("customer_order_count"),
      min: z.number().int().min(0).optional(),
      max: z.number().int().min(0).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("country_code"),
      operator: z.enum(["in", "not_in"]),
      countries: z.array(z.string().regex(ISO_COUNTRY_RE)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("currency_code"),
      operator: z.enum(["in", "not_in"]),
      currencies: z.array(z.string().regex(ISO_CURRENCY_RE)).min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("utm_param"),
      param: UtmParamKeySchema,
      operator: StringOperatorSchema,
      value: z.string().optional(),
      values: z.array(z.string()).optional(),
    })
    .strict(),
]);

export const ConditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    LeafConditionSchema,
    z
      .object({
        type: z.literal("group"),
        match: z.enum(["all", "any", "not"]),
        conditions: z.array(ConditionSchema).min(1),
      })
      .strict(),
  ]),
);

const FlowKey = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
const AttributeKeys = z
  .array(
    LineAttributeSchema.shape.key.refine(
      (key) =>
        key.trim() !== "" &&
        !key.startsWith("_") &&
        !BINDING_KEY_UNSAFE_RE.test(key) &&
        !FORBIDDEN_KEY_PATTERN.test(key),
      "Attribute binding keys must be public, nonblank, safe text and cannot reference secrets",
    ),
  )
  .max(128);

export const AttributeBindingSchema = z
  .strictObject({
    mode: z.enum(["static", "inherit_from_cart", "requires_configuration"]),
    requiredKeys: AttributeKeys.optional(),
    optionalKeys: AttributeKeys.optional(),
    sourceStrategy: z.enum(["trigger_line", "primary_line", "any_matching_line"]).optional(),
    missingPolicy: z
      .enum(["hide", "launch_configurator", "fallback_static", "configure", "error"])
      .optional(),
    configuratorFlowKey: FlowKey.optional(),
    presetKey: FlowKey.optional(),
  })
  .superRefine((binding, ctx) => {
    if (
      binding.mode === "inherit_from_cart" &&
      (!binding.requiredKeys || binding.requiredKeys.length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["requiredKeys"],
        message: "inherit_from_cart requires at least one requiredKey",
      });
    }
    if (binding.mode === "requires_configuration" && !binding.configuratorFlowKey) {
      ctx.addIssue({
        code: "custom",
        path: ["configuratorFlowKey"],
        message: "requires_configuration requires configuratorFlowKey",
      });
    }
    if (
      (binding.missingPolicy === "configure" || binding.missingPolicy === "launch_configurator") &&
      !binding.configuratorFlowKey
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["configuratorFlowKey"],
        message: "configure/launch_configurator missingPolicy requires configuratorFlowKey",
      });
    }
  });

export const FlowBindingsSchema = z.preprocess(
  guardRawRecordKeys,
  z.record(
    z.string().min(1).max(256),
    z.strictObject({
      configuratorFlowKey: FlowKey,
      presetKey: FlowKey.optional(),
      entryRoute: z
        .string()
        .max(512)
        .regex(/^\/(?!\/)[^\\\s]*$/)
        .refine(isSafeRoutePath, "entryRoute must be a safe absolute path")
        .optional(),
      returnToCart: z.boolean().optional(),
    }),
  ),
);
const BindingFields = {
  attributeBinding: AttributeBindingSchema.optional(),
  flowBindings: FlowBindingsSchema.optional(),
};

function safeText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine(
      (v) => v.trim().length > 0 && !BINDING_KEY_UNSAFE_RE.test(v),
      "Expected nonblank plain text",
    );
}
const CopyField = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (v) => v.trim().length > 0 && !BINDING_KEY_UNSAFE_RE.test(v) && [...v].length <= 200,
    "Expected nonblank plain text of at most 200 Unicode characters",
  )
  .optional();
export const CopyOverrideSchema = z.strictObject({
  heading: CopyField,
  subheading: CopyField,
  ctaLabel: CopyField,
  badge: CopyField,
});
export const RuleActionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("metafield_references"),
    ...MetafieldFields,
    referenceType: z.enum(["variant", "product"]).optional(),
    source: z.enum(["cart_lines", "highest_value_item"]).optional(),
    limit: z.int().min(1).max(24).optional(),
    excludeInCart: z.boolean().optional(),
    includeUnavailable: z.boolean().optional(),
    customAttributes: z.array(LineAttributeSchema).optional(),
    attributeBinding: AttributeBindingSchema.optional(),
    copyOverride: CopyOverrideSchema.optional(),
    badge: safeText(60).optional(),
  }),
  z.strictObject({
    type: z.literal("no_products"),
    attributeBinding: AttributeBindingSchema.optional(),
  }),
  z
    .object({
      type: z.literal("static_variants"),
      copyOverride: CopyOverrideSchema.optional(),
      attributeBinding: AttributeBindingSchema.optional(),
      variantIds: z.array(z.string().min(1)).min(1),
      excludeInCart: z.boolean().optional(),
      customAttributes: z.array(LineAttributeSchema).optional(),
      badge: safeText(60).optional(),
      discountPercent: z.number().min(0).max(100).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("collection_filter"),
      copyOverride: CopyOverrideSchema.optional(),
      attributeBinding: AttributeBindingSchema.optional(),
      collectionId: z.string().min(1),
      minPriceCents: z.int().nonnegative().optional(),
      maxPriceCents: z.int().nonnegative().optional(),
      sortBy: z.enum(["bestselling", "price_asc", "price_desc", "manual"]).optional(),
      limit: z.number().int().min(1).max(24).optional(),
      excludeInCart: z.boolean().optional(),
      includeUnavailable: z.boolean().optional(),
      customAttributes: z.array(LineAttributeSchema).optional(),
      badge: safeText(60).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("copurchase"),
      copyOverride: CopyOverrideSchema.optional(),
      attributeBinding: AttributeBindingSchema.optional(),
      source: z.enum(["cart_products", "highest_value_item"]).optional(),
      minConfidence: z.number().min(0).max(1).optional(),
      minSupport: z.number().min(0).max(1).optional(),
      limit: z.number().int().min(1).max(24).optional(),
      excludeInCart: z.boolean().optional(),
      customAttributes: z.array(LineAttributeSchema).optional(),
      badge: safeText(60).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("variant_upgrade"),
      copyOverride: CopyOverrideSchema.optional(),
      attributeBinding: AttributeBindingSchema.optional(),
      upgrades: z
        .array(
          z
            .object({
              fromVariantId: z.string().min(1).optional(),
              fromProductTag: z.string().min(1).optional(),
              toVariantId: z.string().min(1),
              priceDeltaCents: z.number().int().optional(),
              label: safeText(80).optional(),
            })
            .strict(),
        )
        .min(1),
      excludeInCart: z.boolean().optional(),
      customAttributes: z.array(LineAttributeSchema).optional(),
    })
    .strict(),
]);

export const RuleSchema = z
  .object({
    id: z.string().regex(KEY_SLUG_RE),
    name: safeText(120).optional(),
    priority: z.number().int().min(-1000).max(10000).optional(),
    match: z.enum(["all", "any"]),
    conditions: z.array(ConditionSchema),
    action: RuleActionSchema,
    stopOnMatch: z.boolean().optional(),
  })
  .strict();

export const RulesetSchema = z
  .object({
    id: z.string().regex(KEY_SLUG_RE),
    name: safeText(120),
    version: z.number().int().min(1).default(1),
    enabled: z.boolean().default(true),
    maxResults: z.number().int().min(1).max(24).optional(),
    rules: z.array(RuleSchema),
    fallbackAction: RuleActionSchema.optional(),
  })
  .strict()
  .superRefine((ruleset, ctx) => {
    const errors = validateRulesetAst(ruleset as Ruleset);
    for (const msg of errors) {
      ctx.addIssue({ code: "custom", message: msg });
    }
  });

export const HostBindingSchema = z
  .object({
    adapter: z.enum(["shopify", "commerce"]),
    deployment: z.string().min(1).max(260),
    shopId: z.string().regex(SHOP_ID_RE).optional(),
    clientId: z.string().regex(CLIENT_ID_RE).optional(),
    shopDomain: z
      .string()
      .max(253)
      .regex(PUBLIC_HOSTNAME_RE, "shopDomain must be a lowercase public hostname")
      .refine(
        (domain) => !NON_PUBLIC_TLDS.has(domain.slice(domain.lastIndexOf(".") + 1)),
        "shopDomain must be a lowercase public hostname",
      )
      .optional(),
    apiVersion: z.string().min(1).max(32).default("2026-10"),
    scopes: z.array(z.string().min(1).max(128)).default([]),
    secretSlotRef: z
      .string()
      .max(256)
      .regex(
        SECRET_SLOT_REF_RE,
        "secretSlotRef must be a secret reference URI (e.g. doppler:project/config:KEY)",
      )
      .optional(),
    webhookSecretSlotRef: z
      .string()
      .max(256)
      .regex(
        SECRET_SLOT_REF_RE,
        "webhookSecretSlotRef must be a secret reference URI (e.g. doppler:project/config:KEY)",
      )
      .optional(),
    checkoutBlockProviderId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((host, ctx) => {
    if (host.adapter === "shopify" && host.deployment !== "shopify") {
      ctx.addIssue({
        code: "custom",
        path: ["deployment"],
        message: 'shopify adapter requires deployment to be "shopify"',
      });
    }
    if (
      host.adapter === "shopify" &&
      host.shopDomain !== undefined &&
      !SHOPIFY_SHOP_DOMAIN_RE.test(host.shopDomain)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["shopDomain"],
        message: "shopify adapter requires shopDomain to be a <shop>.myshopify.com domain",
      });
    }
  });

const BlockSurfaceSchema = z.enum([
  "checkout",
  "thank_you",
  "order_status",
  "cart",
  "post_purchase",
]);

const BaseBlockFields = {
  key: z.string().regex(KEY_SLUG_RE),
  surface: BlockSurfaceSchema,
  slot: z.string().min(1).max(128),
  displayOrder: z.number().int().min(0).max(1000).default(0),
  enabled: z.boolean().default(true),
  rulesetKey: z.string().regex(KEY_SLUG_RE).optional(),
};

const ProgressBarTierSchema = z
  .object({
    thresholdCents: z.number().int().positive(),
    rewardType: z.enum(["free_shipping", "free_gift", "percent_discount", "fixed_discount"]),
    label: safeText(80),
    completedLabel: safeText(80).optional(),
    giftVariantId: z.string().min(1).optional(),
    discountPercent: z.number().min(1).max(100).optional(),
    discountCents: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((tier, ctx) => {
    if (tier.rewardType === "free_gift" && tier.giftVariantId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["giftVariantId"],
        message: 'free_gift tier requires "giftVariantId"',
      });
    }
    if (tier.rewardType === "percent_discount" && tier.discountPercent === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["discountPercent"],
        message: 'percent_discount tier requires "discountPercent"',
      });
    }
    if (tier.rewardType === "fixed_discount" && tier.discountCents === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["discountCents"],
        message: 'fixed_discount tier requires "discountCents"',
      });
    }
  });

// Match the rules engine's quantity tiers and the function bridge's bundle inputs.
const Quantity = z.int().min(1).max(2000);
const BreakMinQuantity = z.int().min(2).max(2000);
const Cents = z.int().nonnegative();
const PositiveCents = z.int().min(1);
const Percent = z.int().min(0).max(100);
const PositivePercent = z.int().min(1).max(100);
/** Exclusions are forwarded onto discount Function rules, so they obey the manifest's identifier rule. */
const ExclusionId = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => v.trim() === v, "Identifiers must not have surrounding whitespace")
    // `isWellFormed` is ES2024 (Node 20+); the workspace lib stops at ES2023.
    .refine(
      (v) => (v as string & { isWellFormed(): boolean }).isWellFormed(),
      "Identifiers must be well-formed Unicode",
    );
const BundleId = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => id.trim() === id);
export const QuantityBreakTiers = z
  .array(
    z.union([
      z.strictObject({ minQuantity: BreakMinQuantity, percentOff: PositivePercent }),
      z.strictObject({ minQuantity: BreakMinQuantity, fixedCentsOff: PositiveCents }),
      z.strictObject({ minQuantity: BreakMinQuantity, fixedUnitPriceCents: Cents }),
    ]),
  )
  .refine(
    (tiers) => new Set(tiers.map((t) => t.minQuantity)).size === tiers.length,
    "Duplicate quantity break threshold",
  )
  .refine(
    (tiers) => tiers.every((tier, i) => i === 0 || tiers[i - 1]!.minQuantity < tier.minQuantity),
    "Quantity break tiers must be in strictly ascending minQuantity order",
  );

export const CartTransformBundle = z.discriminatedUnion("type", [
  z
    .strictObject({
      type: z.literal("lines_merge"),
      parentVariantId: BundleId,
      title: BundleId,
      components: z
        .array(z.strictObject({ variantId: BundleId, quantity: Quantity }))
        .min(1)
        .optional(),
      mixAndMatch: z
        .strictObject({
          productIds: z.array(BundleId).optional(),
          tags: z.array(BundleId).optional(),
          quantity: Quantity,
        })
        .refine((m) => m.productIds?.length || m.tags?.length, "Specify products or tags")
        .optional(),
      discountPercent: Percent.optional(),
      fixedBundlePriceCents: Cents.optional(),
      maxBundlesPerOrder: Quantity.optional(),
    })
    .refine(
      (bundle) => (bundle.components === undefined) !== (bundle.mixAndMatch === undefined),
      "Specify either components or mixAndMatch",
    )
    .refine(
      (bundle) =>
        bundle.discountPercent === undefined || bundle.fixedBundlePriceCents === undefined,
      "Choose at most one bundle discount",
    ),
  z.strictObject({
    type: z.literal("line_expand"),
    parentVariantId: BundleId,
    components: z
      .array(
        z.union([
          z.strictObject({
            merchandiseId: BundleId,
            quantity: Quantity,
            weightBps: z.int().min(1).max(10000),
          }),
          z.strictObject({
            merchandiseId: BundleId,
            quantity: Quantity,
            fixedUnitPriceCents: Cents,
          }),
        ]),
      )
      .min(1)
      .max(150)
      .refine((parts) => {
        const total = parts.reduce(
          (sum, part) => sum + ("weightBps" in part ? part.weightBps : 0),
          0,
        );
        return total === 0 || total === 10000;
      }, "Bundle weights must add up to 10000 basis points"),
  }),
]);
const PostPurchaseOfferFields = {
  ...BindingFields,
  quantityBreakTiers: QuantityBreakTiers.optional(),
};
/**
 * Cart Transform runs on carts and checkouts only; a post-purchase changeset adds variants through `applyChangeset`,
 * so post-purchase steps take `PostPurchaseOfferFields` and never carry bundles.
 */
const CartOfferFields = {
  ...PostPurchaseOfferFields,
  cartTransformBundles: z.array(CartTransformBundle).optional(),
  /** The currency of every minor-unit amount in `cartTransformBundles`; required when any bundle has one. */
  currencyCode: z.string().regex(ISO_CURRENCY_RE).optional(),
};

/** True when a bundle prices in minor units, which only mean something in one currency. */
export function cartTransformBundlesHaveAmounts(
  bundles: readonly z.output<typeof CartTransformBundle>[] | undefined,
): boolean {
  return (bundles ?? []).some((bundle) =>
    bundle.type === "lines_merge"
      ? bundle.fixedBundlePriceCents !== undefined
      : bundle.components.some((part) => "fixedUnitPriceCents" in part),
  );
}

const PostPurchaseStepSchema = z
  .object({
    stepKey: z.string().regex(KEY_SLUG_RE),
    ...PostPurchaseOfferFields,
    heading: safeText(140),
    subheading: safeText(240).optional(),
    rulesetKey: z.string().regex(KEY_SLUG_RE).optional(),
    variantId: z.string().min(1).optional(),
    discountPercent: z.number().min(0).max(100).optional(),
    timerSeconds: z.number().int().min(0).max(3600).optional(),
    acceptNextStepKey: z.string().regex(KEY_SLUG_RE).optional(),
    declineNextStepKey: z.string().regex(KEY_SLUG_RE).optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    if (step.rulesetKey === undefined && step.variantId === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `post-purchase step "${step.stepKey}" requires rulesetKey and/or variantId`,
      });
    }
  });

export const BlockSchema = z.discriminatedUnion("blockType", [
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("upsell_offer"),
      ...CartOfferFields,
      heading: safeText(120),
      variantIds: z.array(z.string().min(1)).max(3).optional(),
      maxItems: z.number().int().min(1).max(3).default(3),
      ctaLabel: safeText(40),
      customAttributes: z.array(LineAttributeSchema).optional(),
      experimentKey: z.string().regex(KEY_SLUG_RE).optional(),
    })
    .strict(),
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("callout_banner"),
      tone: z.enum(["info", "success", "warning", "neutral"]),
      title: safeText(100),
      body: safeText(280),
    })
    .strict(),
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("survey_card"),
      surveyKey: z.string().regex(KEY_SLUG_RE),
    })
    .strict(),
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("control_holdout"),
      experimentKey: z.string().regex(KEY_SLUG_RE),
      label: safeText(120).optional(),
    })
    .strict(),
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("smart_cart_progress_bar"),
      excludedVariantIds: z.array(ExclusionId(256)).max(200).optional(),
      excludedTags: z.array(ExclusionId(128)).max(200).optional(),
      currencyCode: z.string().regex(ISO_CURRENCY_RE),
      tiers: z.array(ProgressBarTierSchema).min(1).max(5),
    })
    .strict(),
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("smart_cart_cross_sell"),
      ...CartOfferFields,
      heading: safeText(120),
      maxItems: z.number().int().min(1).max(6).default(3),
      ctaLabel: safeText(40),
      showSubscriptionToggle: z.boolean().optional(),
      sellingPlanGroupKey: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("smart_cart_addon"),
      ...CartOfferFields,
      requiredProductIds: z.array(z.string().min(1).max(256)).max(200).optional(),
      requiredVariantIds: z.array(z.string().min(1).max(256)).max(200).optional(),
      requiredTags: z.array(z.string().min(1).max(128)).max(200).optional(),
      autoRemoveOrphan: z.boolean().optional(),
      heading: safeText(120),
      description: safeText(240).optional(),
      variantId: z.string().min(1),
      ctaLabel: safeText(40).optional(),
      defaultEnabled: z.boolean().default(false),
      customAttributes: z.array(LineAttributeSchema).default([]),
      allowSubscriptionUpgrade: z.boolean().optional(),
      sellingPlanId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      ...BaseBlockFields,
      blockType: z.literal("post_purchase_funnel"),
      steps: z.array(PostPurchaseStepSchema).min(1).max(5),
    })
    .strict(),
]);

const SurveyOptionSchema = z
  .object({
    key: z.string().regex(KEY_SLUG_RE),
    label: safeText(80),
  })
  .strict();

const FollowUpQuestionSchema = z
  .object({
    parentOptionKey: z.string().regex(KEY_SLUG_RE),
    prompt: safeText(200),
    options: z.array(SurveyOptionSchema).max(20).optional(),
    allowFreeText: z.boolean().default(true),
    metafieldKey: MetafieldName.max(64).optional(),
  })
  .strict();

export const SurveyIncentiveSchema = z.strictObject({
  couponCode: z
    .string()
    .min(1)
    .max(64)
    .refine(
      (v) => v.trim().length > 0 && !BINDING_KEY_UNSAFE_RE.test(v),
      "Coupon code must be nonblank safe text",
    )
    .transform((v) => v.trim()),
  label: safeText(160).optional(),
  autoApply: z.boolean().optional(),
});

/** Private DNS namespaces. `localhost` needs no suffix entry: it is a single label, which is never a public host. */
const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".localdomain", ".home.arpa"] as const;

/**
 * `PUBLIC_HOSTNAME_RE` already rejects every IP literal, so loopback, private, link-local, CGNAT, metadata and
 * reserved addresses need no enumeration: an IPv4 literal's last label starts with a digit and an IPv6 literal keeps
 * its brackets. It also rejects single-label hosts, which covers `localhost` and any intranet short name.
 */
function isPublicPromoHost(hostname: string): boolean {
  return (
    PUBLIC_HOSTNAME_RE.test(hostname) &&
    !NON_PUBLIC_TLDS.has(hostname.slice(hostname.lastIndexOf(".") + 1)) &&
    !PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
}

const PromoHref = z
  .string()
  .max(2048)
  .refine((v) => {
    if (/[<>"'\s\\\p{Cc}\p{Cf}]|%(?:0[\da-f]|1[\da-f]|7f|5c)/iu.test(v)) return false;
    let decodedAll: string;
    try {
      decodedAll = decodeURIComponent(v);
    } catch {
      return false;
    }
    if (CONTROL_CHARS_RE.test(decodedAll) || /\\/.test(decodedAll)) return false;
    // Reject `..` before and after percent-decoding, so `%2e%2e` cannot smuggle a dot segment past the check.
    if (DOT_SEGMENT_RE.test(v) || DOT_SEGMENT_RE.test(decodedAll.split(/[?#]/, 1)[0]!))
      return false;
    if (v.startsWith("/")) {
      const path = v.split(/[?#]/, 1)[0]!;
      return !path.includes("//") && !/%2f/i.test(path);
    }
    if (!/^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(v) || !URL.canParse(v)) return false;
    const url = new URL(v);
    return !url.username && !url.password && isPublicPromoHost(url.hostname);
  }, "Expected a safe relative path or public HTTPS URL");
const Paths = z
  .array(PromoHref.refine((v) => v.startsWith("/") && !/[?#]/.test(v)))
  .max(100)
  .optional();
const TargetingFields = {
  countries: z.array(z.string().regex(ISO_COUNTRY_RE)).max(250).optional(),
  devices: z.array(safeText(32)).max(20).optional(),
  utm: boundedRecord(safeText(256)).optional(),
  suppressOnPaths: Paths,
};
// Storewide promos can use other experiments, but only this surface records promo impressions.
export const PROMO_IMPRESSION_SURFACE = "landing_page";

const PromoFields = {
  key: z.string().regex(KEY_SLUG_RE),
  enabled: z.boolean().default(true),
  experimentKey: z.string().regex(KEY_SLUG_RE).optional(),
  ctaLabel: CopyField,
  ctaHref: PromoHref.optional(),
};
const CountdownFields = {
  message: CopyField,
  onExpire: z.enum(["hide", "show_expired_message"]).optional(),
  expiredMessage: CopyField,
};
const PromoTrigger = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exit_intent") }),
  z.strictObject({ type: z.literal("scroll_percent"), minPercent: z.int().min(1).max(100) }),
  z.strictObject({ type: z.literal("dwell_seconds"), minSeconds: z.int().min(0).max(3600) }),
  z
    .strictObject({ type: z.literal("cart_value"), ...CentsRange })
    .refine(({ minCents, maxCents }) =>
      minCents === undefined
        ? maxCents !== undefined
        : maxCents === undefined || minCents <= maxCents,
    ),
]);
export const PromoPlacementSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...PromoFields,
    kind: z.literal("promo_bar"),
    targeting: z.strictObject({ ...TargetingFields, pathPrefixes: Paths }).optional(),
    messages: z.array(safeText(500)).min(1).max(20),
    completedMessage: safeText(500).optional(),
    freeShippingThresholdCents: z.int().nonnegative().optional(),
    currencyCode: z.string().regex(ISO_CURRENCY_RE).optional(),
    locale: safeText(64).optional(),
    dismissible: z.boolean().optional(),
    excludedVariantIds: z.array(safeText(256)).max(200).optional(),
    excludedTags: z.array(safeText(256)).max(200).optional(),
    countdown: z
      .discriminatedUnion("mode", [
        z.strictObject({
          ...CountdownFields,
          mode: z.literal("fixed"),
          endsAtIso: z.iso.datetime({ offset: true }),
        }),
        z.strictObject({
          ...CountdownFields,
          mode: z.literal("evergreen"),
          durationSeconds: z.int().min(1).max(604800),
          startedAtMs: z.int().nonnegative().optional(),
        }),
      ])
      .optional(),
  }),
  z.strictObject({
    ...PromoFields,
    key: z.string().regex(OVERLAY_KEY_RE),
    kind: z.literal("promo_overlay"),
    targeting: z.strictObject({ ...TargetingFields, includePathPrefixes: Paths }).optional(),
    heading: safeText(200),
    body: safeText(2000).optional(),
    badge: CopyField,
    triggers: z.array(PromoTrigger).min(1).max(10),
    frequency: z
      .strictObject({
        cooldownHours: z.number().nonnegative().optional(),
        maxImpressions: z.int().positive().optional(),
        suppressAfterConversion: z.boolean().optional(),
      })
      .optional(),
    leadCapture: z
      .strictObject({
        channels: z
          .array(z.enum(["email", "sms"]))
          .min(1)
          .max(2)
          .refine((v) => new Set(v).size === v.length),
        consentRequired: z.literal(true),
        consentText: safeText(2000),
        submitLabel: CopyField,
        privacyPolicyHref: PromoHref.optional(),
        campaignsWebhookSlotRef: z.string().max(256).regex(SECRET_SLOT_REF_RE).optional(),
      })
      .optional(),
    incentive: SurveyIncentiveSchema.optional(),
  }),
]);

export const SurveySchema = z
  .object({
    incentive: SurveyIncentiveSchema.optional(),
    key: z.string().regex(KEY_SLUG_RE),
    slot: z
      .enum(["thank_you_after_details", "order_status_after_details"])
      .default("thank_you_after_details"),
    prompt: safeText(200),
    questionType: z
      .enum(["single_choice", "multi_response", "nps", "open_ended", "date"])
      .optional(),
    targetProductIds: z.array(z.string().min(1).max(256)).max(200).optional(),
    targetCountries: z.array(z.string().regex(ISO_COUNTRY_RE)).max(250).optional(),
    options: z.array(SurveyOptionSchema).max(20).default([]),
    maxSelections: z.number().int().min(1).max(20).optional(),
    excludeOrderTags: z.array(z.string().min(1).max(64)).max(50).optional(),
    followUpQuestions: z.array(FollowUpQuestionSchema).max(20).optional(),
    randomizeOptions: z.boolean().default(true),
    allowOther: z.boolean().default(true),
    otherLabel: safeText(60).optional(),
    skipReturningCustomers: z.boolean().default(true),
    metafieldNamespace: MetafieldName.max(64).default("archway_convert"),
    metafieldKey: MetafieldName.max(64).default("attribution_source"),
    enabled: z.boolean().default(true),
  })
  .strict()
  .superRefine((survey, ctx) => {
    const type = survey.questionType ?? "single_choice";
    if ((type === "single_choice" || type === "multi_response") && survey.options.length < 2) {
      ctx.addIssue({
        code: "custom",
        path: ["options"],
        message: "Choice surveys require at least two options",
      });
    }
    if (survey.maxSelections !== undefined && type !== "multi_response") {
      ctx.addIssue({
        code: "custom",
        path: ["maxSelections"],
        message: "maxSelections is only valid for multi_response surveys",
      });
    }
    const seenOptions = new Set<string>();
    for (let i = 0; i < survey.options.length; i++) {
      const optKey = survey.options[i]!.key;
      if (seenOptions.has(optKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["options", i, "key"],
          message: `duplicate survey option key "${optKey}"`,
        });
      }
      seenOptions.add(optKey);
    }

    if ((type === "single_choice" || type === "multi_response") && survey.allowOther)
      seenOptions.add("other");
    const seenParents = new Set<string>();
    survey.followUpQuestions?.forEach((followUp, i) => {
      const { parentOptionKey, options, allowFreeText, metafieldKey } = followUp;
      const path = ["followUpQuestions", i, "parentOptionKey"];
      if (!seenOptions.has(parentOptionKey)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `unknown parent option key "${parentOptionKey}"`,
        });
      } else if (seenParents.has(parentOptionKey)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `duplicate parent option key "${parentOptionKey}"`,
        });
      }
      seenParents.add(parentOptionKey);

      if (metafieldKey !== undefined && metafieldKey === survey.metafieldKey) {
        ctx.addIssue({
          code: "custom",
          path: ["followUpQuestions", i, "metafieldKey"],
          message: `followUp metafieldKey "${metafieldKey}" must differ from survey metafieldKey`,
        });
      }
      if (!allowFreeText && (!options || options.length === 0)) {
        ctx.addIssue({
          code: "custom",
          path: ["followUpQuestions", i, "options"],
          message: "followUp question requires options when allowFreeText is false",
        });
      }
      if (options) {
        const seenFollowUpOptions = new Set<string>();
        for (let j = 0; j < options.length; j++) {
          const optKey = options[j]!.key;
          if (seenFollowUpOptions.has(optKey)) {
            ctx.addIssue({
              code: "custom",
              path: ["followUpQuestions", i, "options", j, "key"],
              message: `duplicate followUp option key "${optKey}"`,
            });
          }
          seenFollowUpOptions.add(optKey);
        }
      }
    });
  })
  .meta({
    // Express the conditional minimum in the generated JSON Schema as well.
    anyOf: [
      {
        required: ["questionType"],
        properties: { questionType: { enum: ["nps", "open_ended", "date"] } },
      },
      { required: ["options"], properties: { options: { type: "array", minItems: 2 } } },
    ],
  });

export const GuardrailsSchema = z.strictObject({
  minExposuresPerArm: z.int().nonnegative().optional(),
  minConversionsPerArm: z.int().nonnegative().optional(),
  minWinProbability: z.number().min(0).max(1).optional(),
});

export const ExperimentSchema = z
  .object({
    key: z.string().regex(KEY_SLUG_RE),
    name: safeText(120),
    surface: z.enum([
      "checkout",
      "thank_you",
      "order_status",
      "cart",
      "post_purchase",
      "landing_page",
    ]),
    slot: z.string().min(1).max(128),
    status: z.enum(["draft", "running", "paused", "concluded", "archived"]).default("draft"),
    variants: z
      .array(
        z
          .object({
            variantKey: z.string().regex(KEY_SLUG_RE),
            weight: z.number().int().min(0).max(100),
            isHoldout: z.boolean().default(false),
            blockKey: z.string().regex(KEY_SLUG_RE).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(10),
    guardrails: GuardrailsSchema.optional(),
    winnerVariantKey: z.string().regex(KEY_SLUG_RE).optional(),
  })
  .strict()
  .superRefine((exp, ctx) => {
    const errors = validateExperimentVariants(exp.variants);
    for (const msg of errors) {
      ctx.addIssue({ code: "custom", message: msg });
    }
    if (exp.status === "concluded" && exp.winnerVariantKey === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["winnerVariantKey"],
        message: 'concluded experiment must specify "winnerVariantKey"',
      });
    }
    if (
      exp.winnerVariantKey !== undefined &&
      !exp.variants.some((v) => v.variantKey === exp.winnerVariantKey)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["winnerVariantKey"],
        message: `winnerVariantKey "${exp.winnerVariantKey}" does not match any variant`,
      });
    }
  });

/**
 * A content reference the landing-page content bridge resolves: a slug path, optionally prefixed by one of the two
 * reference schemes in use. Every other scheme (`https:`, `file:`, `javascript:`, `data:`), backslash, whitespace,
 * control character and `..` segment is rejected, because no segment may start with a dot.
 */
const CONTENT_REF_RE =
  /^(?:(?:cms|mdx):\/\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const ContentRef = z
  .string()
  .min(1)
  .max(256)
  .regex(CONTENT_REF_RE, "Expected a cms:// or mdx:// reference, or a safe slug path");

export const LandingPageSchema = z
  .object({
    key: z.string().regex(KEY_SLUG_RE),
    ...BindingFields,
    slug: z.string().max(128).regex(PAGE_SLUG_RE),
    title: safeText(160),
    cmsDocumentRef: ContentRef,
    mdxBlocksRef: ContentRef.optional(),
    rulesetKey: z.string().regex(KEY_SLUG_RE).optional(),
    experimentKey: z.string().regex(KEY_SLUG_RE).optional(),
    offerBindings: z
      .array(
        z
          .object({
            ...BindingFields,
            slotKey: z.string().regex(KEY_SLUG_RE),
            variantId: z.string().min(1).max(512),
            sellingPlanId: z.string().min(1).max(512).optional(),
            badge: safeText(60).optional(),
            customAttributes: z.array(LineAttributeSchema).optional(),
          })
          .strict(),
      )
      .default([]),
    targeting: z
      .object({
        utmSources: z.array(z.string().min(1).max(512)).optional(),
        utmCampaigns: z.array(z.string().min(1).max(512)).optional(),
        countries: z.array(z.string().regex(ISO_COUNTRY_RE)).optional(),
        customerTags: z.array(z.string().min(1).max(512)).optional(),
      })
      .strict()
      .default({}),
    enabled: z.boolean().default(false),
  })
  .strict()
  .superRefine((page, ctx) => {
    const seenSlots = new Set<string>();
    for (let i = 0; i < page.offerBindings.length; i++) {
      const slotKey = page.offerBindings[i]!.slotKey;
      if (seenSlots.has(slotKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["offerBindings", i, "slotKey"],
          message: `duplicate offerBinding slotKey "${slotKey}"`,
        });
      }
      seenSlots.add(slotKey);
    }
  });

// Secret & PII recursive scanner — guarantees convert-profile.json is always Git/PR safe.
const ALLOWED_SECRET_REF_KEYS = new Set([
  "campaignsWebhookSlotRef",
  "secretSlotRef",
  "webhookSecretSlotRef",
  "secretKeyRef",
  "hasSecret",
  // archway.convert.config.v1 envelope reference keys; their values are still scanned.
  "$secretRef",
  "secret_slot_ref",
  "webhook_secret_slot_ref",
  "campaigns_webhook_secret_ref",
]);

const FORBIDDEN_KEY_PATTERN =
  /(secret|token|password|passwd|apikey|api_key|privatekey|private_key|authorization|credential)/i;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: "Shopify Admin token", regex: /\bshp(?:at|ca|pa|ss|ua)_[A-Za-z0-9_-]{16,}\b/ },
  { label: "Stripe API or webhook secret", regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { label: "Webhook signing secret", regex: /\bwhsec_[A-Za-z0-9]{16,}\b/ },
  { label: "Doppler service or API token", regex: /\bdp\.(?:st|sa|pt|ct)\.[A-Za-z0-9._-]{16,}\b/ },
  { label: "AWS access key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    label: "GitHub token",
    regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  { label: "Authorization header token", regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}\b/i },
  { label: "PEM private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

const PII_VALUE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: "US SSN PII", regex: /\b\d{3}-\d{2}-\d{4}\b/ },
];

const MAX_SCAN_STRING_LENGTH = 8192;
const MAX_SCAN_DEPTH = 32;
const MAX_URL_SCHEME_LENGTH = 32;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isEmailLocalChar(code: number): boolean {
  // [A-Za-z0-9._%+-]
  return (
    isAsciiLetter(code) ||
    isAsciiDigit(code) ||
    code === 46 ||
    code === 95 ||
    code === 37 ||
    code === 43 ||
    code === 45
  );
}

function isEmailDomainChar(code: number): boolean {
  // [A-Za-z0-9.-]
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 46 || code === 45;
}

/**
 * Strictly linear equivalent of `/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/`. Domain runs never contain `@`,
 * so the run scanned after each `@` is disjoint from every other run: total work is O(n).
 */
export function hasEmailPii(text: string): boolean {
  let at = text.indexOf("@");
  while (at !== -1) {
    if (at > 0 && isEmailLocalChar(text.charCodeAt(at - 1))) {
      let end = at + 1;
      while (end < text.length && isEmailDomainChar(text.charCodeAt(end))) {
        end++;
      }
      // Need a domain label (>= 1 char) then `.` then >= 2 ASCII letters inside the run.
      for (let dot = at + 2; dot + 2 < end; dot++) {
        if (
          text.charCodeAt(dot) === 46 &&
          isAsciiLetter(text.charCodeAt(dot + 1)) &&
          isAsciiLetter(text.charCodeAt(dot + 2))
        ) {
          return true;
        }
      }
    }
    at = text.indexOf("@", at + 1);
  }
  return false;
}

function isWordChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 95;
}

function isUrlSchemeChar(code: number): boolean {
  // [A-Za-z0-9+.-]
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 43 || code === 46 || code === 45;
}

const WHITESPACE_CHAR = /\s/;

function isScanWhitespace(code: number): boolean {
  return WHITESPACE_CHAR.test(String.fromCharCode(code));
}

/** True when a scheme `[A-Za-z][A-Za-z0-9+.-]*` (<= 32 chars) starting at a word boundary ends right before `idx`. */
function hasSchemeBefore(text: string, idx: number): boolean {
  const floor = Math.max(0, idx - MAX_URL_SCHEME_LENGTH);
  let start = idx;
  while (start > floor && isUrlSchemeChar(text.charCodeAt(start - 1))) {
    start--;
  }
  for (let p = start; p < idx; p++) {
    if (isAsciiLetter(text.charCodeAt(p)) && (p === 0 || !isWordChar(text.charCodeAt(p - 1)))) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly linear detector for `scheme://user:pass@host`. Each `://` scans back at most 32 chars and forward to the
 * next `/`, `?`, `#` or whitespace, which is never past the next `://`'s own `/`.
 */
export function hasUrlCredentials(text: string): boolean {
  let pos = text.indexOf("://");
  while (pos !== -1) {
    if (hasSchemeBefore(text, pos)) {
      const authorityStart = pos + 3;
      let authorityEnd = authorityStart;
      while (authorityEnd < text.length) {
        const code = text.charCodeAt(authorityEnd);
        if (code === 47 || code === 63 || code === 35 || isScanWhitespace(code)) {
          break;
        }
        authorityEnd++;
      }
      const authority = text.slice(authorityStart, authorityEnd);
      const colon = authority.indexOf(":");
      if (colon > 0 && !authority.slice(0, colon).includes("@")) {
        const at = authority.indexOf("@", colon + 1);
        if (at > colon + 1 && at < authority.length - 1) {
          return true;
        }
      }
    }
    pos = text.indexOf("://", pos + 3);
  }
  return false;
}

function isBase64UrlChar(code: number): boolean {
  // [A-Za-z0-9_-]
  return isWordChar(code) || code === 45;
}

/** End (exclusive) of the [A-Za-z0-9_-] run starting at `start`. */
function base64UrlRunEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && isBase64UrlChar(text.charCodeAt(end))) end++;
  return end;
}

/**
 * Largest index e in [start, end) where a regex `\b` can follow a greedy
 * `[A-Za-z0-9_-]` match ending at e: text[e] is a word char and the next char
 * (if inside the run) is not. Returns -1 when none exists. O(run length).
 */
function lastBoundaryEnd(text: string, start: number, end: number): number {
  for (let e = end - 1; e >= start; e--) {
    if (!isWordChar(text.charCodeAt(e))) continue;
    if (e + 1 === end || !isWordChar(text.charCodeAt(e + 1))) return e;
  }
  return -1;
}

const PROVIDER_KEY_PREFIXES = [
  "sk-ant-",
  "sk-proj-",
  "xoxb-",
  "xoxa-",
  "xoxp-",
  "xoxr-",
  "xoxs-",
] as const;

/** Strictly O(n) equivalent of /\b(?:sk-ant-|sk-proj-|xox[baprs]-)[A-Za-z0-9_-]{16,}\b/. */
export function hasProviderApiKey(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (!isBase64UrlChar(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const end = base64UrlRunEnd(text, i);
    const lastEnd = lastBoundaryEnd(text, i, end);
    if (lastEnd >= 0) {
      for (let j = i; j < end; j++) {
        // \b before the prefix: run start, or preceded by "-" inside the run.
        if (j > i && text.charCodeAt(j - 1) !== 45) continue;
        for (const prefix of PROVIDER_KEY_PREFIXES) {
          if (text.startsWith(prefix, j) && lastEnd >= j + prefix.length + 15) return true;
        }
      }
    }
    i = end;
  }
  return false;
}

/** Strictly O(n) equivalent of the JWT regex, anchored on ".eyJ". */
export function hasJwtCredential(text: string): boolean {
  let pos = 0;
  for (;;) {
    const dot1 = text.indexOf(".eyJ", pos);
    if (dot1 < 0) return false;
    pos = dot1 + 4;
    let headerStart = dot1;
    while (headerStart > 0 && isBase64UrlChar(text.charCodeAt(headerStart - 1))) headerStart--;
    // Header: "eyJ" at a word boundary (run start or after "-") with 13+ chars to dot1.
    let headerOk = false;
    for (let s = headerStart; s + 13 <= dot1; s++) {
      if (s > headerStart && text.charCodeAt(s - 1) !== 45) continue;
      if (text.startsWith("eyJ", s)) {
        headerOk = true;
        break;
      }
    }
    if (!headerOk) continue;
    const dot2 = base64UrlRunEnd(text, dot1 + 1);
    pos = Math.max(pos, dot2);
    if (dot2 - (dot1 + 1) < 13 || text.charCodeAt(dot2) !== 46) continue;
    const sigEnd = base64UrlRunEnd(text, dot2 + 1);
    if (lastBoundaryEnd(text, dot2 + 1, sigEnd) - (dot2 + 1) >= 9) return true;
  }
}

/**
 * A candidate payment card number: 13-19 digits with optional single space or dash separators. The boundaries keep a
 * digit run that belongs to something else out of the candidate set entirely, which is what makes zero false
 * positives reachable: a path segment (`gid://shopify/Order/820982911946154508`), an identifier
 * (`cfg_0000000000000000`), a UUID group (`11111111-1111-4111-8111-...`) and a decimal literal are all excluded by
 * the leading `[-\w/.]` and trailing `[-\w]` guards.
 */
const PAN_CANDIDATE_RE = /(?<![-\w/.])\d(?:[ -]?\d){12,18}(?![-\w])/g;

/**
 * Issuer prefixes and lengths of cards in circulation. Luhn alone is not enough: roughly one bare numeric id in ten
 * passes it, and Shopify product, variant and order ids are bare numeric strings that legitimately appear in config.
 */
const PAN_ISSUER_PATTERNS: readonly RegExp[] = [
  /^4\d{15}$/, // Visa, 16
  /^4\d{18}$/, // Visa, 19
  /^(?:5[1-5]|2[2-7])\d{14}$/, // Mastercard, 16
  /^3[47]\d{13}$/, // American Express, 15
  /^(?:6011|65\d{2}|64[4-9]\d)\d{12}$/, // Discover, 16
  /^(?:6011|65\d{2}|64[4-9]\d)\d{15}$/, // Discover, 19
  /^35\d{14}$/, // JCB, 16
  /^3(?:0[0-5]|[68]\d)\d{11}$/, // Diners Club, 14
  /^62\d{14,17}$/, // UnionPay, 16-19
];

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

export function hasPaymentCardNumber(text: string): boolean {
  for (const match of text.matchAll(PAN_CANDIDATE_RE)) {
    const digits = match[0].replaceAll(/[ -]/g, "");
    if (PAN_ISSUER_PATTERNS.some((pattern) => pattern.test(digits)) && passesLuhn(digits)) {
      return true;
    }
  }
  return false;
}

/**
 * International (+CC …) and formatted national numbers, the same shapes as the sink scanner in `packages/host` (which
 * stays stricter on egress and does not exempt code tokens). Bare digit runs are deliberately not matched, because
 * Shopify ids are long digit strings; a separator or a `+` is required.
 */
const PHONE_VALUE_PATTERNS: readonly RegExp[] = [
  /(?<![\w+])\+\d[\d\s().-]{7,17}\d(?!\d)/g,
  /(?<![\d])\(\d{3}\)[\s.-]?\d{3}[\s.-]\d{4}(?!\d)/g,
  /(?<![\d])\d{3}[\s.-]\d{3}[\s.-]\d{4}(?!\d)/g,
];

/** The hyphen-joined alphanumeric run that ends exactly where a phone-shaped match begins. */
const HYPHEN_JOINED_PREFIX = /[A-Za-z0-9-]*$/;
/** A lone North American trunk prefix (`1-800-555-0199`) still reads as a phone number, not a code segment. */
const TRUNK_PREFIX = /^1-$/;

/**
 * Merchant codes such as `SKU-123-456-7890-BLK` or `ITEM-212-555-0199` embed phone-shaped digit groups. A match that
 * is hyphen-joined to another alphanumeric segment on either side belongs to that code token, not to free text.
 */
function isInsideCodeToken(text: string, start: number, end: number): boolean {
  if (/^-[A-Za-z0-9]/.test(text.slice(end, end + 2))) return true;
  const prefix = HYPHEN_JOINED_PREFIX.exec(text.slice(0, start))![0];
  return prefix.endsWith("-") && /[A-Za-z0-9]/.test(prefix) && !TRUNK_PREFIX.test(prefix);
}

export function hasPhoneNumberPii(text: string): boolean {
  return PHONE_VALUE_PATTERNS.some((pattern) => {
    for (const match of text.matchAll(pattern)) {
      if (!isInsideCodeToken(text, match.index, match.index + match[0].length)) return true;
    }
    return false;
  });
}

export function scanForSecretsOrPii(value: unknown, path = "$", depth = 0): string[] {
  const issues: string[] = [];
  if (depth > MAX_SCAN_DEPTH) {
    issues.push(`${path}: payload nesting exceeds ${MAX_SCAN_DEPTH}-level security scan limit`);
    return issues;
  }
  if (typeof value === "string") {
    if (value.length > MAX_SCAN_STRING_LENGTH) {
      issues.push(
        `${path}: string exceeds ${MAX_SCAN_STRING_LENGTH}-character security scan limit`,
      );
      return issues;
    }
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.regex.test(value)) {
        issues.push(`${path}: plaintext secret detected (${pattern.label})`);
      }
    }
    if (hasProviderApiKey(value)) {
      issues.push(`${path}: plaintext secret detected (Provider API key)`);
    }
    if (hasJwtCredential(value)) {
      issues.push(`${path}: plaintext secret detected (JWT credential)`);
    }
    if (hasUrlCredentials(value)) {
      issues.push(`${path}: plaintext secret detected (URL-embedded credentials)`);
    }
    for (const pattern of PII_VALUE_PATTERNS) {
      if (pattern.regex.test(value)) {
        issues.push(`${path}: PII detected (${pattern.label})`);
      }
    }
    if (hasEmailPii(value)) {
      issues.push(`${path}: PII detected (email address PII)`);
    }
    if (hasPaymentCardNumber(value)) {
      issues.push(`${path}: PII detected (payment card number)`);
    }
    if (hasPhoneNumberPii(value)) {
      issues.push(`${path}: PII detected (phone number)`);
    }
    return issues;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      issues.push(...scanForSecretsOrPii(value[i], `${path}[${i}]`, depth + 1));
    }
    return issues;
  }

  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // Also inspect key/value attribute & metafield objects so `{ key: "api_secret", value: "..." }`
    // or `{ namespace: "custom", key: "api_secret", value: "..." }` cannot bypass checks.
    if (
      typeof record["key"] === "string" &&
      "value" in record &&
      FORBIDDEN_KEY_PATTERN.test(record["key"]) &&
      !ALLOWED_SECRET_REF_KEYS.has(record["key"])
    ) {
      issues.push(
        `${path}.key: secret-bearing attribute key "${record["key"]}" is forbidden in convert-profile.json`,
      );
    }

    for (const [key, nested] of Object.entries(record)) {
      const childPath = `${path}.${key}`;
      if (FORBIDDEN_KEY_PATTERN.test(key) && !ALLOWED_SECRET_REF_KEYS.has(key)) {
        issues.push(
          `${childPath}: secret-bearing key "${key}" is forbidden in convert-profile.json`,
        );
      }
      issues.push(...scanForSecretsOrPii(nested, childPath, depth + 1));
    }
  }

  return issues;
}

const CHECKOUT_PCI_SURFACES = new Set(["checkout", "thank_you", "order_status"]);
const CHECKOUT_PCI_BLOCK_TYPES = new Set([
  "upsell_offer",
  "callout_banner",
  "survey_card",
  "control_holdout",
]);
const CART_BLOCK_TYPES = new Set([
  "smart_cart_progress_bar",
  "smart_cart_cross_sell",
  "smart_cart_addon",
]);

function hasPostPurchaseCycle(
  steps: ReadonlyArray<{
    readonly stepKey: string;
    readonly acceptNextStepKey?: string | undefined;
    readonly declineNextStepKey?: string | undefined;
  }>,
): boolean {
  const byKey = new Map(steps.map((s) => [s.stepKey, s]));
  const state = new Map<string, 0 | 1 | 2>();

  const dfs = (key: string): boolean => {
    const cur = state.get(key) ?? 0;
    if (cur === 1) return true;
    if (cur === 2) return false;
    state.set(key, 1);
    const step = byKey.get(key);
    if (step) {
      for (const next of [step.acceptNextStepKey, step.declineNextStepKey]) {
        if (next !== undefined && byKey.has(next) && dfs(next)) {
          return true;
        }
      }
    }
    state.set(key, 2);
    return false;
  };

  for (const step of steps) {
    if (dfs(step.stepKey)) return true;
  }
  return false;
}

export const ConvertProfileSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    host: HostBindingSchema,
    rulesets: z.array(RulesetSchema).default([]),
    blocks: z.array(BlockSchema).default([]),
    promoPlacements: z.array(PromoPlacementSchema).optional(),
    surveys: z.array(SurveySchema).default([]),
    experiments: z.array(ExperimentSchema).default([]),
    landingPages: z.array(LandingPageSchema).default([]),
  })
  .strict()
  .superRefine((profile, ctx) => {
    // 1. Secret & PII guard
    for (const finding of scanForSecretsOrPii(profile)) {
      ctx.addIssue({ code: "custom", message: finding });
    }

    // 2. Cart Transform currency: minor-unit bundle amounts name their currency, and one Shopify Cart Transform
    //    serves every enabled block, so those blocks share one currency.
    const transformCurrencies = new Set<string>();
    profile.blocks.forEach((block, i) => {
      if (!("cartTransformBundles" in block)) return;
      if (
        block.currencyCode === undefined &&
        cartTransformBundlesHaveAmounts(block.cartTransformBundles)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "currencyCode"],
          message: "currencyCode is required when cartTransformBundles carry minor-unit amounts",
        });
      }
      // Keep this condition identical to the functions-bridge apply reconciler's.
      if (
        block.enabled &&
        block.cartTransformBundles &&
        block.cartTransformBundles.length > 0 &&
        block.currencyCode !== undefined
      ) {
        transformCurrencies.add(block.currencyCode);
      }
    });
    if (transformCurrencies.size > 1) {
      ctx.addIssue({
        code: "custom",
        path: ["blocks"],
        message: `enabled blocks with cartTransformBundles share one Cart Transform and must use one currencyCode, not ${[...transformCurrencies].toSorted().join(", ")}`,
      });
    }

    // 3. Uniqueness checks
    const rulesetIds = new Set<string>();
    for (let i = 0; i < profile.rulesets.length; i++) {
      const id = profile.rulesets[i]!.id;
      if (rulesetIds.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["rulesets", i, "id"],
          message: `duplicate ruleset id "${id}"`,
        });
      }
      rulesetIds.add(id);
    }

    const blockKeys = new Set<string>();
    for (let i = 0; i < profile.blocks.length; i++) {
      const key = profile.blocks[i]!.key;
      if (blockKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "key"],
          message: `duplicate block key "${key}"`,
        });
      }
      blockKeys.add(key);
    }

    const surveyKeys = new Set<string>();
    for (let i = 0; i < profile.surveys.length; i++) {
      const key = profile.surveys[i]!.key;
      if (surveyKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["surveys", i, "key"],
          message: `duplicate survey key "${key}"`,
        });
      }
      surveyKeys.add(key);
    }

    const experimentKeys = new Set<string>();
    for (let i = 0; i < profile.experiments.length; i++) {
      const key = profile.experiments[i]!.key;
      if (experimentKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["experiments", i, "key"],
          message: `duplicate experiment key "${key}"`,
        });
      }
      experimentKeys.add(key);
    }

    const promoKeys = new Set<string>();
    profile.promoPlacements?.forEach(({ key, experimentKey }, i) => {
      if (promoKeys.has(key))
        ctx.addIssue({
          code: "custom",
          path: ["promoPlacements", i, "key"],
          message: "duplicate promo placement key",
        });
      promoKeys.add(key);
      if (experimentKey !== undefined && !experimentKeys.has(experimentKey))
        ctx.addIssue({
          code: "custom",
          path: ["promoPlacements", i, "experimentKey"],
          message: "unknown experiment",
        });
    });

    const pageKeys = new Set<string>();
    const pageSlugs = new Set<string>();
    for (let i = 0; i < profile.landingPages.length; i++) {
      const page = profile.landingPages[i]!;
      if (pageKeys.has(page.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["landingPages", i, "key"],
          message: `duplicate landing page key "${page.key}"`,
        });
      }
      if (pageSlugs.has(page.slug)) {
        ctx.addIssue({
          code: "custom",
          path: ["landingPages", i, "slug"],
          message: `duplicate landing page slug "${page.slug}"`,
        });
      }
      pageKeys.add(page.key);
      pageSlugs.add(page.slug);
    }

    // 3. PCI surface invariants & cross-reference integrity
    for (let i = 0; i < profile.blocks.length; i++) {
      const block = profile.blocks[i]!;

      if (
        CHECKOUT_PCI_SURFACES.has(block.surface) &&
        !CHECKOUT_PCI_BLOCK_TYPES.has(block.blockType)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "blockType"],
          message: `surface "${block.surface}" only permits declarative CHECKOUTBLOCKS1 types, not "${block.blockType}"`,
        });
      } else if (block.surface === "cart" && !CART_BLOCK_TYPES.has(block.blockType)) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "blockType"],
          message: `surface "cart" only permits smart_cart_* block types, not "${block.blockType}"`,
        });
      } else if (block.surface === "post_purchase" && block.blockType !== "post_purchase_funnel") {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "blockType"],
          message: `surface "post_purchase" only permits "post_purchase_funnel", not "${block.blockType}"`,
        });
      }

      if (block.rulesetKey !== undefined && !rulesetIds.has(block.rulesetKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "rulesetKey"],
          message: `block "${block.key}" references unknown ruleset "${block.rulesetKey}"`,
        });
      }
      if (block.blockType === "survey_card" && !surveyKeys.has(block.surveyKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "surveyKey"],
          message: `survey_card "${block.key}" references unknown survey "${block.surveyKey}"`,
        });
      }
      if (
        (block.blockType === "control_holdout" || block.blockType === "upsell_offer") &&
        block.experimentKey !== undefined &&
        !experimentKeys.has(block.experimentKey)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "experimentKey"],
          message: `block "${block.key}" references unknown experiment "${block.experimentKey}"`,
        });
      }
      if (block.blockType === "smart_cart_progress_bar") {
        const thresholds = new Set<number>();
        for (let t = 0; t < block.tiers.length; t++) {
          const cents = block.tiers[t]!.thresholdCents;
          if (thresholds.has(cents)) {
            ctx.addIssue({
              code: "custom",
              path: ["blocks", i, "tiers", t, "thresholdCents"],
              message: `duplicate progress bar thresholdCents ${cents}`,
            });
          }
          thresholds.add(cents);
        }
      }
      if (block.blockType === "post_purchase_funnel") {
        const stepKeys = new Set<string>();
        for (let s = 0; s < block.steps.length; s++) {
          const step = block.steps[s]!;
          if (stepKeys.has(step.stepKey)) {
            ctx.addIssue({
              code: "custom",
              path: ["blocks", i, "steps", s, "stepKey"],
              message: `duplicate post-purchase stepKey "${step.stepKey}"`,
            });
          }
          stepKeys.add(step.stepKey);
        }
        for (let s = 0; s < block.steps.length; s++) {
          const step = block.steps[s]!;
          if (step.rulesetKey !== undefined && !rulesetIds.has(step.rulesetKey)) {
            ctx.addIssue({
              code: "custom",
              path: ["blocks", i, "steps", s, "rulesetKey"],
              message: `post-purchase step "${step.stepKey}" references unknown ruleset "${step.rulesetKey}"`,
            });
          }
          if (step.acceptNextStepKey !== undefined && !stepKeys.has(step.acceptNextStepKey)) {
            ctx.addIssue({
              code: "custom",
              path: ["blocks", i, "steps", s, "acceptNextStepKey"],
              message: `post-purchase step "${step.stepKey}" references unknown next step "${step.acceptNextStepKey}"`,
            });
          }
          if (step.declineNextStepKey !== undefined && !stepKeys.has(step.declineNextStepKey)) {
            ctx.addIssue({
              code: "custom",
              path: ["blocks", i, "steps", s, "declineNextStepKey"],
              message: `post-purchase step "${step.stepKey}" references unknown decline step "${step.declineNextStepKey}"`,
            });
          }
        }
        if (hasPostPurchaseCycle(block.steps)) {
          ctx.addIssue({
            code: "custom",
            path: ["blocks", i, "steps"],
            message: `post_purchase_funnel "${block.key}" contains a step transition cycle`,
          });
        }
      }
    }

    for (let i = 0; i < profile.experiments.length; i++) {
      const exp = profile.experiments[i]!;
      for (let v = 0; v < exp.variants.length; v++) {
        const variant = exp.variants[v]!;
        if (variant.blockKey !== undefined && !blockKeys.has(variant.blockKey)) {
          ctx.addIssue({
            code: "custom",
            path: ["experiments", i, "variants", v, "blockKey"],
            message: `experiment "${exp.key}" variant "${variant.variantKey}" references unknown block "${variant.blockKey}"`,
          });
        }
      }
    }

    for (let i = 0; i < profile.landingPages.length; i++) {
      const page = profile.landingPages[i]!;
      if (page.rulesetKey !== undefined && !rulesetIds.has(page.rulesetKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["landingPages", i, "rulesetKey"],
          message: `landing page "${page.key}" references unknown ruleset "${page.rulesetKey}"`,
        });
      }
      if (page.experimentKey !== undefined) {
        const exp = profile.experiments.find((e) => e.key === page.experimentKey);
        if (exp === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["landingPages", i, "experimentKey"],
            message: `landing page "${page.key}" references unknown experiment "${page.experimentKey}"`,
          });
        } else if (exp.surface !== "landing_page") {
          ctx.addIssue({
            code: "custom",
            path: ["landingPages", i, "experimentKey"],
            message: `landing page "${page.key}" references experiment "${page.experimentKey}" on non-landing-page surface "${exp.surface}"`,
          });
        }
      }
    }
  });

export type ConvertProfile = z.infer<typeof ConvertProfileSchema>;
export type HostBinding = z.infer<typeof HostBindingSchema>;
export type ProfileBlock = z.infer<typeof BlockSchema>;
export type ProfileSurvey = z.infer<typeof SurveySchema>;
export type ProfileExperiment = z.infer<typeof ExperimentSchema>;
export type ProfileLandingPage = z.infer<typeof LandingPageSchema>;
export type ProfileRuleset = z.infer<typeof RulesetSchema>;

export type ParseProfileResult =
  | { readonly ok: true; readonly value: ConvertProfile }
  | { readonly ok: false; readonly errors: readonly string[] };

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PROFILE_JSON_DEPTH = 32;
const MAX_PROFILE_JSON_NODES = 10_000;

/**
 * Bounds an untrusted document before any recursive consumer sees it. Iterative, so hostile nesting cannot exhaust
 * the stack here, and short-circuiting on the first offending node keeps the cost of a hostile payload linear.
 */
function jsonShapeIssues(value: unknown): string[] {
  const stack: Array<{ node: unknown; path: string; depth: number }> = [
    { node: value, path: "$", depth: 0 },
  ];
  let nodes = 0;
  while (stack.length > 0) {
    const { node, path, depth } = stack.pop()!;
    if (++nodes > MAX_PROFILE_JSON_NODES) {
      return [`$: JSON exceeds ${MAX_PROFILE_JSON_NODES} nodes`];
    }
    if (depth > MAX_PROFILE_JSON_DEPTH) {
      return [`${path}: JSON nesting exceeds ${MAX_PROFILE_JSON_DEPTH} levels`];
    }
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        stack.push({ node: node[i], path: `${path}[${i}]`, depth: depth + 1 });
      }
    } else if (node !== null && typeof node === "object") {
      for (const key of Object.keys(node)) {
        if (FORBIDDEN_JSON_KEYS.has(key)) return [`${path}: forbidden key "${key}"`];
        stack.push({
          node: (node as Record<string, unknown>)[key],
          path: `${path}.${key}`,
          depth: depth + 1,
        });
      }
    }
  }
  return [];
}

export function parseConvertProfile(input: unknown): ParseProfileResult {
  // Shape first: hostile nesting must never reach the recursive condition schema, where Zod would raise a RangeError.
  const shapeIssues = jsonShapeIssues(input);
  if (shapeIssues.length > 0) return { ok: false, errors: shapeIssues };
  // Then the raw secret/PII scan, so unknown keys with secrets get explicit messages and nothing else is reported.
  const rawSecurityIssues = scanForSecretsOrPii(input);
  if (rawSecurityIssues.length > 0) {
    return { ok: false, errors: [...new Set(rawSecurityIssues)] };
  }
  const parsed = ConvertProfileSchema.safeParse(input);
  if (!parsed.success) {
    const zodIssues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "$";
      return `${path}: ${issue.message}`;
    });
    return { ok: false, errors: [...new Set(zodIssues)] };
  }
  return { ok: true, value: parsed.data };
}

export function generateConvertProfileJsonSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(ConvertProfileSchema, {
    target: "draft-2020-12",
    io: "input",
  }) as Record<string, unknown>;

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://archwayai.com/schemas/convert-profile.v1.schema.json",
    title: "Archway Convert Profile (v1.0.0)",
    description:
      "Canonical, secret-free, PII-free declarative configuration profile for Archway Convert.",
    ...generated,
  };
}
