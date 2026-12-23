import {
  AttributeBindingSchema,
  CopyOverrideSchema,
  FlowBindingsSchema,
  EvaluationMetadataSchema,
  MAX_LINE_ATTRIBUTES,
  ProductSignalFields,
  UpsellOfferModeSchema,
  type UpsellOfferMode,
} from "@archwayai/convert-config";
import { parseDecimalMoneyToMinorUnits as parseMoney } from "@archwayai/convert-config";
import { COMMERCE_SURVEY_IDENTIFIER_RE } from "@archwayai/convert-config/survey-delivery";
import { isValidUuid } from "@archwayai/convert-db";
import { normalizeOrderId } from "@archwayai/convert-host";
import { z } from "zod";

/** The declarative block contract shared with the Checkout, Thank-You, and Order-Status UI extensions. */
export const CHECKOUT_BLOCKS_CONTRACT = "CHECKOUTBLOCKS1" as const;
export const MAX_RENDER_BUDGET_MS = 800;
export const MAX_UPSELL_OFFERS = 3;
/** Most code points in an offer title; mirrors the checkout extension's `MAX_OFFER_TITLE`. */
export const MAX_OFFER_TITLE = 2_048;

/** A UUID in any case, canonicalized to lower case so one tenant never has two spellings. */
export const TenantIdSchema = z
  .string()
  .refine(isValidUuid, "must be a canonical UUID")
  .transform((id) => id.toLowerCase());
// Mirrors convert-profile key slugs.
export const KeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
/** CHECKOUTBLOCKS1 slots are profile slugs such as `thank_you_after_details`. */
const SlotSchema = KeySchema;
/** A numeric order id or order GID, canonicalized; emails, SSNs, and control characters never pass. */
export const OrderIdSchema = z
  .string()
  .max(64)
  .transform((raw, ctx) => {
    const orderId = normalizeOrderId(raw);
    if (orderId === undefined) {
      ctx.addIssue({ code: "custom", message: "must be a numeric order id or order GID" });
      return z.NEVER;
    }
    return orderId;
  });
export const IdSchema = z.string().min(1).max(256);
const LineAttributeSchema = z
  .object({ key: z.string().min(1).max(128), value: z.string().max(512) })
  .strict();

const CartLineSchema = z
  .object({
    ...ProductSignalFields,
    lineId: IdSchema,
    productId: IdSchema,
    variantId: IdSchema,
    sku: z.string().max(128).optional(),
    quantity: z.number().int().min(1).max(10_000),
    unitPriceCents: z.number().int().min(0),
    collectionIds: z.array(IdSchema).max(100).optional(),
    tags: z.array(z.string().max(255)).max(250).optional(),
    attributes: z.array(LineAttributeSchema).max(50).optional(),
  })
  .strict();

export const RenderRequestSchema = z
  .object({
    tenantId: TenantIdSchema,
    slot: SlotSchema,
    metadata: EvaluationMetadataSchema.optional(),
    cartToken: IdSchema,
    clientId: IdSchema.optional(),
    orderId: OrderIdSchema.optional(),
    orderTags: z.array(z.string().min(1).max(255)).max(250).optional(),
    cartLines: z.array(CartLineSchema).max(250),
    triggerLineId: IdSchema.optional(),
    cartAttributes: z.array(LineAttributeSchema).max(50).optional(),
    appliedDiscountCodes: z.array(IdSchema).max(50).optional(),
    subtotalCents: z.number().int().min(0),
    countryCode: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    // Segment signals only: the strict object refuses names, emails, and any other customer field.
    customer: z
      .object({
        tags: z.array(z.string().max(255)).max(250).optional(),
        isSubscriber: z.boolean().optional(),
        totalSpentCents: z.int().nonnegative().optional(),
        orderCount: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
    utm: z
      .object({
        utm_source: z.string().max(255).optional(),
        utm_medium: z.string().max(255).optional(),
        utm_campaign: z.string().max(255).optional(),
        utm_term: z.string().max(255).optional(),
        utm_content: z.string().max(255).optional(),
        ref: z.string().max(255).optional(),
        path: z.string().max(1024).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type RenderRequest = z.output<typeof RenderRequestSchema>;

// Bounded to 16 integer digits (safely covers MAX_SAFE_INTEGER) and up to 4 decimals (ISO 4217 max).
const DECIMAL_MONEY_RE = /^\d{1,16}(?:\.\d{1,4})?$/;
export const COMMERCE_MAX_CUSTOM_ATTRIBUTES = 5;
export const COMMERCE_IDENTIFIER_RE = COMMERCE_SURVEY_IDENTIFIER_RE;
export const COMMERCE_VARIANT_ID_RE = /^(?:gid:\/\/shopify\/ProductVariant\/)?([1-9]\d{0,18})$/;

/** Every content type CHECKOUTBLOCKS1B can return. Callers that omit `acceptedTypes` get all but `survey_card`. */
export const COMMERCE_BLOCK_TYPES = [
  "upsell_offer",
  "callout_banner",
  "control_holdout",
  "survey_card",
] as const;
export type CommerceBlockType = (typeof COMMERCE_BLOCK_TYPES)[number];
export const CommerceBlockTypeSchema = z.enum(COMMERCE_BLOCK_TYPES);
/** A Commerce-safe identifier that can never name an `Object.prototype` member. */
export const CommerceIdentifierSchema = z
  .string()
  .regex(COMMERCE_IDENTIFIER_RE)
  .refine((v) => !Object.hasOwn(Object.prototype, v), "invalid identifier");

/** Exact decimal-string to integer minor-unit conversion at the ISO-4217 exponent (shared with the Rust kernel). */
export function parseDecimalMoneyToMinorUnits(
  raw: string,
  currencyCode: string,
): number | undefined {
  return parseMoney(raw, currencyCode);
}

export const CommerceCartLineSchema = z
  .object({
    productId: IdSchema,
    variantId: IdSchema,
    quantity: z.number().int().min(1).max(10_000),
  })
  .strict();

export const CommerceRenderRequestSchema = z
  .object({
    orgId: TenantIdSchema,
    clientId: IdSchema,
    slot: SlotSchema,
    cartToken: IdSchema,
    cartLines: z.array(CommerceCartLineSchema).max(250),
    subtotal: z.string().regex(DECIMAL_MONEY_RE),
    countryCode: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .nullable()
      .optional(),
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    // v1.1, all optional: a v1.0 caller sends none and keeps the v1.0 surface.
    orderId: OrderIdSchema.optional(),
    placementId: CommerceIdentifierSchema.optional(),
    acceptedTypes: z
      .array(CommerceBlockTypeSchema)
      .min(1)
      .max(COMMERCE_BLOCK_TYPES.length)
      .refine((types) => new Set(types).size === types.length, "duplicate type")
      .optional(),
  })
  .strict();

export type CommerceRenderRequest = z.output<typeof CommerceRenderRequestSchema>;

export interface CommerceExperimentMetadata {
  readonly experimentId: string;
  readonly variantKey: string;
}

export type CommerceContentBlock =
  | {
      readonly type: "upsell_offer";
      readonly heading: string;
      readonly variantIds: readonly string[];
      readonly ctaLabel: string;
      readonly mode?: UpsellOfferMode;
      readonly customAttributes?: ReadonlyArray<{ readonly key: string; readonly value: string }>;
      readonly experiment?: CommerceExperimentMetadata;
    }
  | {
      readonly type: "callout_banner";
      readonly tone: "info" | "success" | "warning" | "neutral";
      readonly title: string;
      readonly body: string;
    }
  | {
      readonly type: "control_holdout";
      readonly experiment?: CommerceExperimentMetadata;
    }
  | {
      readonly type: "survey_card";
      readonly surveyKey: string;
      readonly prompt: string;
      readonly questionType: "single_choice" | "multi_response" | "nps" | "date" | "open_ended";
      readonly maxSelections?: number;
      readonly options?: ReadonlyArray<{ readonly key: string; readonly label: string }>;
      readonly allowOther?: boolean;
      readonly otherLabel?: string;
      readonly submitLabel: string;
    };

export const ExperimentTagSchema = z
  .object({
    experimentId: z.string().min(1),
    variantKey: z.string().min(1),
    sourceApp: z.literal("archway-convert"),
  })
  .strict();

export const UpsellOfferSchema = z
  .object({
    variantId: z.string().min(1),
    productId: z.string().min(1).optional(),
    title: z
      .string()
      .max(MAX_OFFER_TITLE * 2)
      .refine((value) => [...value].length <= MAX_OFFER_TITLE, "title too long")
      .optional(),
    priceCents: z.number().int().min(0).optional(),
    currencyCode: z.string().optional(),
    badge: z.string().optional(),
    copyOverride: CopyOverrideSchema.optional(),
    discountPercent: z.number().min(0).max(100).optional(),
    upgradeFromVariantId: z.string().optional(),
    priceDeltaCents: z.number().int().optional(),
    customAttributes: z.array(LineAttributeSchema).max(MAX_LINE_ATTRIBUTES),
    attributeBinding: AttributeBindingSchema.optional(),
    configuratorFlowKey: AttributeBindingSchema.shape.configuratorFlowKey,
  })
  .strict();

export const CheckoutBlockSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("upsell_offer"),
      blockKey: z.string(),
      heading: z.string(),
      subheading: z.string().optional(),
      badge: z.string().optional(),
      copyOverride: CopyOverrideSchema.optional(),
      ctaLabel: z.string(),
      mode: UpsellOfferModeSchema.optional(),
      flowBindings: FlowBindingsSchema.optional(),
      offers: z.array(UpsellOfferSchema).min(1).max(MAX_UPSELL_OFFERS),
      experiment: ExperimentTagSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("callout_banner"),
      blockKey: z.string(),
      tone: z.enum(["info", "success", "warning", "neutral"]),
      title: z.string(),
      body: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("survey_card"),
      blockKey: z.string(),
      surveyKey: z.string(),
      prompt: z.string(),
      questionType: z
        .enum(["single_choice", "multi_response", "nps", "date", "open_ended"])
        .optional(),
      maxSelections: z.number().int().min(1).max(20).optional(),
      options: z.array(z.object({ key: z.string(), label: z.string() }).strict()),
      allowOther: z.boolean(),
      otherLabel: z.string().optional(),
    })
    .strict()
    .refine(
      (card) =>
        (card.questionType !== undefined &&
          card.questionType !== "single_choice" &&
          card.questionType !== "multi_response") ||
        card.options.length >= 2,
    ),
  z
    .object({
      type: z.literal("control_holdout"),
      blockKey: z.string(),
      experiment: ExperimentTagSchema,
    })
    .strict(),
]);

export const CheckoutBlocksResponseSchema = z
  .object({
    contract: z.literal(CHECKOUT_BLOCKS_CONTRACT),
    tenantId: z.string(),
    slot: z.string(),
    failOpen: z.boolean(),
    blocks: z.array(CheckoutBlockSchema),
  })
  .strict();

export type ExperimentTag = z.infer<typeof ExperimentTagSchema>;
export type UpsellOffer = z.infer<typeof UpsellOfferSchema>;
export type CheckoutBlock = z.infer<typeof CheckoutBlockSchema>;
export type CheckoutBlocksResponse = z.infer<typeof CheckoutBlocksResponseSchema>;

export const CheckoutBlockEventSchema = z
  .object({
    tenantId: TenantIdSchema,
    cartToken: IdSchema,
    slot: SlotSchema,
    surface: z.enum(["checkout", "thank_you", "order_status"]),
    blockKey: KeySchema,
    event: z.enum(["accept", "view", "dismiss"]),
    variantId: IdSchema.optional(),
  })
  .strict();

export type CheckoutBlockEventRequest = z.output<typeof CheckoutBlockEventSchema>;

// Free text permits normal line breaks/tabs (collapsed before metafield writes) while blocking
// NUL, ANSI escapes, other C0/C1 controls, invisible format chars (Bidi/ZWSP), and LS/PS.
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const hasUnsafeFreeText = (value: string) => CONTROL_CHARS_RE.test(value.replace(/[\r\n\t]/g, ""));

const SurveyText = z
  .string()
  .trim()
  .min(1)
  .max(280)
  .refine((value) => !hasUnsafeFreeText(value))
  .optional();
const SurveyAttribution = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((value) => !CONTROL_CHARS_RE.test(value))
  .optional();

export const SurveyOrderSchema = z.strictObject({
  tenantId: TenantIdSchema,
  surveyKey: KeySchema,
  orderId: OrderIdSchema,
});

const SurveyAnswerFields = {
  selectedOptionKey: KeySchema.optional(),
  otherText: SurveyText,
  selectedOptionKeys: z
    .array(KeySchema)
    .min(1)
    .max(21)
    .refine((keys) => new Set(keys).size === keys.length, "duplicate option")
    .optional(),
  npsScore: z.int().min(0).max(10).optional(),
  freeText: SurveyText,
  dateAnswer: z.iso
    .date()
    .refine((date) => !date.startsWith("0000"))
    .optional(),
  responsePosition: z.int32().nonnegative().optional(),
  submitDeltaMs: z.int32().nonnegative().optional(),
  currencyCode: RenderRequestSchema.shape.currencyCode.optional(),
  utmSource: SurveyAttribution,
  utmCampaign: SurveyAttribution,
  couponCode: SurveyAttribution,
};

type SurveyAnswerKey =
  "selectedOptionKey" | "selectedOptionKeys" | "npsScore" | "freeText" | "dateAnswer";
const hasExactlyOneAnswer = (req: Partial<Record<SurveyAnswerKey, unknown>>): boolean =>
  [
    req.selectedOptionKey,
    req.selectedOptionKeys,
    req.npsScore,
    req.freeText,
    req.dateAnswer,
  ].filter((value) => value !== undefined).length === 1;

export const SurveySubmitSchema = SurveyOrderSchema.extend({
  ...SurveyAnswerFields,
  orderSubtotalCents: z.int().nonnegative().optional(),
})
  .refine(hasExactlyOneAnswer, "expected exactly one answer")
  .refine(
    (req) => req.orderSubtotalCents === undefined || req.currencyCode !== undefined,
    "currencyCode is required when orderSubtotalCents is provided",
  );

export type SurveySubmitRequest = z.output<typeof SurveySubmitSchema>;

/** The survey order as Archway Commerce names it; the tenant comes from the verified Commerce signature. */
const CommerceSurveyOrderFields = {
  orgId: TenantIdSchema,
  clientId: IdSchema,
  surveyKey: KeySchema,
  orderId: OrderIdSchema,
};

export const CommerceSurveySubmitSchema = z
  .strictObject({
    ...CommerceSurveyOrderFields,
    ...SurveyAnswerFields,
    // A decimal string at the currency's ISO-4217 exponent, like `subtotal` on commerce-render.
    subtotal: z.string().regex(DECIMAL_MONEY_RE).optional(),
  })
  .refine(hasExactlyOneAnswer, "expected exactly one answer")
  .refine(
    (req) => req.subtotal === undefined || req.currencyCode !== undefined,
    "currencyCode is required when subtotal is provided",
  );

export type CommerceSurveySubmitRequest = z.output<typeof CommerceSurveySubmitSchema>;

export const CommerceSurveyClarifySchema = z
  .strictObject({
    ...CommerceSurveyOrderFields,
    selectedOptionKey: KeySchema.optional(),
    freeText: SurveyText,
  })
  .refine(
    (req) => req.selectedOptionKey !== undefined || req.freeText !== undefined,
    "expected selectedOptionKey or freeText",
  );

export type CommerceSurveyClarifyRequest = z.output<typeof CommerceSurveyClarifySchema>;

export function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`);
}

const PercentFraction = z.number().min(0).max(1);
export const EvaluationContextSchema = z.strictObject({
  cart: z.strictObject({
    currencyCode: RenderRequestSchema.shape.currencyCode,
    subtotalCents: RenderRequestSchema.shape.subtotalCents,
    lines: RenderRequestSchema.shape.cartLines,
  }),
  triggerLineId: RenderRequestSchema.shape.triggerLineId,
  cartAttributes: RenderRequestSchema.shape.cartAttributes,
  appliedDiscountCodes: RenderRequestSchema.shape.appliedDiscountCodes,
  customer: RenderRequestSchema.shape.customer,
  countryCode: RenderRequestSchema.shape.countryCode.optional(),
  metadata: RenderRequestSchema.shape.metadata,
  utm: RenderRequestSchema.shape.utm,
  catalog: z
    .array(
      z.strictObject({
        productId: IdSchema,
        variantId: IdSchema,
        priceCents: z.int().nonnegative(),
        collectionIds: z.array(IdSchema).max(100),
        available: z.boolean(),
        ...ProductSignalFields,
        bestsellerRank: z.int().nonnegative().optional(),
        manualOrder: z.int().nonnegative().optional(),
      }),
    )
    .max(200)
    .optional(),
  copurchaseEdges: z
    .array(
      z.strictObject({
        sourceProductId: IdSchema,
        targetProductId: IdSchema,
        targetVariantId: IdSchema,
        cooccurrenceCount: z.int().nonnegative(),
        support: PercentFraction,
        confidence: PercentFraction,
        lift: z.number().nonnegative(),
      }),
    )
    .max(200)
    .optional(),
});
