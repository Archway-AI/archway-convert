import { AttributeBindingSchema, LineAttributeSchema } from "@archwayai/convert-config";
import { z } from "zod";

export const TermsSchema = z.strictObject({
  stepKey: z.string().min(1),
  variantId: z.string().min(1),
  unitPriceCents: z.int().nonnegative(),
  discountPercent: z.int().min(0).max(100),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  expiresAt: z.int(),
  attributeBinding: AttributeBindingSchema.optional(),
  configuratorFlowKey: AttributeBindingSchema.shape.configuratorFlowKey,
  customAttributes: z.array(LineAttributeSchema).optional(),
});
export const OfferSchema = TermsSchema.extend({ offerToken: z.string().regex(/^[a-f0-9]{64}$/) });
export type PostPurchaseOffer = z.infer<typeof OfferSchema>;
export type Terms = z.infer<typeof TermsSchema>;

/** Matches convert-kernel: the discount rounds half-up to the cent and the charge is the rest. */
export function chargeCents({ unitPriceCents, discountPercent }: Terms) {
  const discount = (BigInt(unitPriceCents) * BigInt(discountPercent) + 50n) / 100n;
  return Number(BigInt(unitPriceCents) - discount);
}
