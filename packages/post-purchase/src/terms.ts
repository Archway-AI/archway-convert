import { AttributeBindingSchema, LineAttributeSchema } from "@archwayai/convert-config";
import { z } from "zod";

/** Control, format (including bidi overrides) and line/paragraph separator characters never reach a buyer. */
export const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
export const MAX_STEP_KEY_LENGTH = 128;
export const MAX_VARIANT_ID_LENGTH = 256;
export const MAX_CHANGESET_ATTRIBUTES = 10;

const boundedText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !UNSAFE_TEXT_RE.test(value));

export const TermsSchema = z.strictObject({
  stepKey: boundedText(MAX_STEP_KEY_LENGTH),
  variantId: boundedText(MAX_VARIANT_ID_LENGTH),
  unitPriceCents: z.int().nonnegative(),
  discountPercent: z.int().min(0).max(100),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  expiresAt: z.int(),
  attributeBinding: AttributeBindingSchema.optional(),
  configuratorFlowKey: AttributeBindingSchema.shape.configuratorFlowKey,
  customAttributes: z.array(LineAttributeSchema).max(MAX_CHANGESET_ATTRIBUTES).optional(),
});
export const OfferSchema = TermsSchema.extend({ offerToken: z.string().regex(/^[a-f0-9]{64}$/) });
export type PostPurchaseOffer = z.infer<typeof OfferSchema>;
export type Terms = z.infer<typeof TermsSchema>;

/** Matches convert-kernel: the discount rounds half-up to the cent and the charge is the rest. */
export function chargeCents({ unitPriceCents, discountPercent }: Terms) {
  const discount = (BigInt(unitPriceCents) * BigInt(discountPercent) + 50n) / 100n;
  return Number(BigInt(unitPriceCents) - discount);
}
