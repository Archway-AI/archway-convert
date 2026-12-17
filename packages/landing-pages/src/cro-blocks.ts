import { scanForSecretsOrPii } from "@archwayai/convert-config/schema";
import type { VBlock } from "@archwayai/mdx-blocks";
import { z } from "zod";

const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
const privateField =
  /(?:secret|passw(?:or)?d|token|api[-_]?key|authorization|signature|email|phone)\s*[:=]/i;
const contactNumber = /(?:^|[^\d])(?:\d[ ().-]{0,2}){9,18}\d(?:$|[^\d])/;
const copy = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^<>\p{Cc}\p{Cf}]+$/u)
  .refine((value) => !privateField.test(value) && !contactNumber.test(value));
const cents = z.int().nonnegative();
const shared = { key, heading: copy };

function publicUrl(value: string): boolean {
  if (
    !/^(?:https:\/\/[^/]|\/(?!\/))/i.test(value) ||
    /[\s\\<>\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
  )
    return false;
  try {
    const url = new URL(value, "https://example.invalid");
    const decoded = decodeURIComponent(value);
    const decodedUrl = new URL(decoded, "https://example.invalid");
    return (
      !url.username &&
      !url.password &&
      !/[<>\\\p{Cc}\p{Cf}\u2028\u2029]/u.test(decoded) &&
      !decoded.startsWith("//") &&
      !url.pathname.startsWith("//") &&
      !decodedUrl.pathname.startsWith("//") &&
      !privateField.test(decoded) &&
      scanForSecretsOrPii(decoded).length === 0
    );
  } catch {
    return false;
  }
}

const link = z.string().max(2048).refine(publicUrl);
const quantityBreak = z.strictObject({
  ...shared,
  slotKey: key,
  tiers: z
    .array(z.strictObject({ minQuantity: z.int().positive(), unitPriceCents: cents }))
    .min(1)
    .refine(
      (tiers) => tiers.every((tier, i) => tier.minQuantity > (tiers[i - 1]?.minQuantity ?? 0)),
      "Tier quantities must increase",
    )
    .readonly(),
});
const bundleBuilder = z.strictObject({
  ...shared,
  slotKeys: z
    .array(key)
    .min(2)
    .refine((keys) => new Set(keys).size === keys.length, "Bundle slots must be distinct")
    .readonly(),
  bundlePriceCents: cents,
});
const offerStrip = z.strictObject({ ...shared, ctaLabel: copy, href: link });
const trustSignals = z.strictObject({
  ...shared,
  signals: z
    .array(z.strictObject({ label: copy, iconUrl: link.optional() }))
    .min(1)
    .readonly(),
});

type Descriptor<Name extends string, Props> = Extract<VBlock, { kind: "rawMdx" }> & {
  readonly component: Name;
  readonly props: Props;
};

// Only a validated identifier enters MDX. Renderers look up the structured props by key.
function descriptor<Name extends string, Props extends { key: string }>(
  component: Name,
  props: Props,
): Descriptor<Name, Props> {
  if (scanForSecretsOrPii(props).length) throw new Error("CRO blocks require public content");
  return { kind: "rawMdx", text: `<${component} blockKey="${props.key}" />`, component, props };
}

export function createQuantityBreakBlock(input: z.input<typeof quantityBreak>) {
  return descriptor("QuantityBreak", quantityBreak.parse(input));
}
export function createBundleBuilderBlock(input: z.input<typeof bundleBuilder>) {
  return descriptor("BundleBuilder", bundleBuilder.parse(input));
}
export function createOfferStripBlock(input: z.input<typeof offerStrip>) {
  return descriptor("OfferStrip", offerStrip.parse(input));
}
export function createTrustSignalsBlock(input: z.input<typeof trustSignals>) {
  return descriptor("TrustSignals", trustSignals.parse(input));
}

export type QuantityBreakBlockDescriptor = ReturnType<typeof createQuantityBreakBlock>;
export type BundleBuilderBlockDescriptor = ReturnType<typeof createBundleBuilderBlock>;
export type OfferStripBlockDescriptor = ReturnType<typeof createOfferStripBlock>;
export type TrustSignalsBlockDescriptor = ReturnType<typeof createTrustSignalsBlock>;
