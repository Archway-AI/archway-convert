import { isValidUuid } from "@archwayai/convert-db";
import { normalizeOrderId } from "@archwayai/convert-host";
import { z } from "zod";

/** The declarative block contract shared with the Checkout, Thank-You, and Order-Status UI extensions. */
export const CHECKOUT_BLOCKS_CONTRACT = "CHECKOUTBLOCKS1" as const;
export const MAX_RENDER_BUDGET_MS = 800;
export const MAX_UPSELL_OFFERS = 3;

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
const IdSchema = z.string().min(1).max(256);
const LineAttributeSchema = z
  .object({ key: z.string().min(1).max(128), value: z.string().max(512) })
  .strict();

const CartLineSchema = z
  .object({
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
    cartToken: IdSchema,
    clientId: IdSchema.optional(),
    orderId: OrderIdSchema.optional(),
    orderTags: z.array(z.string().min(1).max(255)).max(250).optional(),
    cartLines: z.array(CartLineSchema).max(250),
    subtotalCents: z.number().int().min(0),
    countryCode: z.string().regex(/^[A-Z]{2}$/),
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    // Segment signals only: the strict object refuses names, emails, and any other customer field.
    customer: z
      .object({
        tags: z.array(z.string().max(255)).max(250).optional(),
        isSubscriber: z.boolean().optional(),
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
    title: z.string().optional(),
    priceCents: z.number().int().min(0).optional(),
    currencyCode: z.string().optional(),
    badge: z.string().optional(),
    discountPercent: z.number().min(0).max(100).optional(),
    upgradeFromVariantId: z.string().optional(),
    priceDeltaCents: z.number().int().optional(),
    customAttributes: z.array(LineAttributeSchema),
  })
  .strict();

export const CheckoutBlockSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("upsell_offer"),
      blockKey: z.string(),
      heading: z.string(),
      ctaLabel: z.string(),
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
      options: z.array(z.object({ key: z.string(), label: z.string() }).strict()).min(2),
      allowOther: z.boolean(),
      otherLabel: z.string().optional(),
    })
    .strict(),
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

export const SurveySubmitSchema = z
  .object({
    tenantId: TenantIdSchema,
    surveyKey: KeySchema,
    orderId: OrderIdSchema,
    selectedOptionKey: KeySchema,
    otherText: z.string().trim().min(1).max(280).optional(),
  })
  .strict();

export type SurveySubmitRequest = z.output<typeof SurveySubmitSchema>;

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
  customer: RenderRequestSchema.shape.customer,
  countryCode: RenderRequestSchema.shape.countryCode.optional(),
  utm: RenderRequestSchema.shape.utm,
  catalog: z
    .array(
      z.strictObject({
        productId: IdSchema,
        variantId: IdSchema,
        priceCents: z.int().nonnegative(),
        collectionIds: z.array(IdSchema).max(100),
        available: z.boolean(),
        bestsellerRank: z.int().nonnegative().optional(),
        manualOrder: z.int().nonnegative().optional(),
      }),
    )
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
    .optional(),
});
