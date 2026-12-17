import {
  parseFrontmatterData,
  splitFrontmatter,
  type FrontmatterData,
} from "@archwayai/cms-core/frontmatter";
import type { ProfileLandingPage } from "@archwayai/convert-config";
import type { BucketAssignment, CartContext, LineAttribute } from "@archwayai/convert-rules-engine";
import { parseMdxToBlocks, type VBlock } from "@archwayai/mdx-blocks";
import type { CheckoutAttribution } from "./attribution.ts";
import {
  AttributeBindingSchema,
  LandingPageFlowBindingSchema,
  type LandingPageFlowBinding,
  type AttributeBinding,
  type HydratedOffer,
} from "./storefront.ts";

export type ContentLoadRequest = Pick<ProfileLandingPage, "cmsDocumentRef" | "mdxBlocksRef"> & {
  variantKey?: string | undefined;
  blockKey?: string | undefined;
};

export type ContentDocumentLoader = (refs: ContentLoadRequest) => Promise<string>;

export interface BoundContent<T> {
  source: string;
  frontmatter: FrontmatterData;
  blocks: VBlock[];
  unboundSlotBlockIndices: readonly number[];
  slots: { blockIndex: number; offer: T }[];
}

export function parseOfferSlotKey(block: VBlock): string | null {
  if (block.kind !== "rawMdx") return null;
  const marker = /^<OfferSlot\s([\s\S]*?)(?:\/>|>\s*<\/OfferSlot>)$/.exec(block.text.trim());
  if (!marker?.[1]) return null;
  let props = marker[1].trim();
  let key: string | null = null;
  while (props) {
    const prop = /^([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')(?:\s+|$)/.exec(props);
    if (!prop) return null;
    if (prop[1] === "slotKey") {
      const value = prop[2] ?? prop[3] ?? "";
      if (key !== null || !/^[a-z0-9_-]+$/.test(value)) return null;
      key = value;
    }
    props = props.slice(prop[0].length);
  }
  return key;
}

export function bindContent<T extends { slotKey: string }>(
  source: string,
  offers: readonly T[],
): BoundContent<T> {
  const frontmatter = parseFrontmatterData(source);
  const blocks = parseMdxToBlocks(splitFrontmatter(source).body);
  const bySlot = new Map(offers.map((offer) => [offer.slotKey, offer]));
  const slots: BoundContent<T>["slots"] = [];
  const unboundSlotBlockIndices: number[] = [];
  for (const [blockIndex, block] of blocks.entries()) {
    const key = parseOfferSlotKey(block);
    if (!key) continue;
    const offer = bySlot.get(key);
    if (offer) slots.push({ blockIndex, offer });
    else unboundSlotBlockIndices.push(blockIndex);
  }
  return { source, frontmatter, blocks, slots, unboundSlotBlockIndices };
}

/** Enrich pages after profile validation. Supports both profile record and slot-array flowBindings. */
export interface ShoppableLandingPage extends Omit<
  ProfileLandingPage,
  "flowBindings" | "offerBindings"
> {
  flowBindings?: ProfileLandingPage["flowBindings"] | readonly LandingPageFlowBinding[] | undefined;
  offerBindings: (Omit<ProfileLandingPage["offerBindings"][number], "attributeBinding"> & {
    attributeBinding?: AttributeBinding | undefined;
  })[];
}

export function resolveLandingPageFlowBinding(
  bindings: ProfileLandingPage["flowBindings"] | readonly LandingPageFlowBinding[],
  slotKey: string,
  variantKey?: string,
): LandingPageFlowBinding | undefined {
  if (!bindings) return undefined;
  if (!Array.isArray(bindings)) {
    const rec = bindings as Record<
      string,
      { readonly configuratorFlowKey: string; readonly presetKey?: string | undefined }
    >;
    const key =
      variantKey && Object.hasOwn(rec, variantKey)
        ? variantKey
        : Object.hasOwn(rec, slotKey)
          ? slotKey
          : undefined;
    const entry = key !== undefined ? rec[key] : undefined;
    if (!entry) return undefined;
    return LandingPageFlowBindingSchema.parse({
      slotKey,
      ...(variantKey && key === variantKey ? { variantKey } : {}),
      configuratorFlowKey: entry.configuratorFlowKey,
      ...(entry.presetKey !== undefined ? { presetKey: entry.presetKey } : {}),
    });
  }
  const byVariant = new Map<string | undefined, LandingPageFlowBinding>();
  for (const binding of bindings) {
    if (binding.slotKey !== slotKey) continue;
    if (byVariant.has(binding.variantKey)) throw new Error("Duplicate landing page flow binding");
    byVariant.set(binding.variantKey, LandingPageFlowBindingSchema.parse(binding));
  }
  return byVariant.get(variantKey) ?? byVariant.get(undefined);
}

function inheritAttributes(
  fixed: readonly LineAttribute[],
  binding: AttributeBinding,
  cart: CartContext,
): readonly LineAttribute[] {
  const required = binding.requiredKeys ?? [];
  const allowed = new Set([...required, ...(binding.optionalKeys ?? [])]);
  const defaults = new Map(fixed.map(({ key, value }) => [key, value]));
  if (defaults.size !== fixed.length) throw new Error("Duplicate static attribute key");
  // A single cart line must satisfy the offer. Never combine different configurations.
  for (const line of cart.lines) {
    const values = new Map(defaults);
    for (const { key, value } of line.attributes ?? []) {
      if (
        allowed.has(key) &&
        !values.has(key) &&
        value.trim() &&
        value.length <= 512 &&
        !/[<>\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
      )
        values.set(key, value);
    }
    if (values.size > fixed.length && required.every((key) => values.get(key)?.trim()))
      return Array.from(values, ([key, value]) => ({ key, value }));
  }
  return fixed;
}

export interface ShoppablePageRequest {
  source: string;
  offers: readonly HydratedOffer[];
  page: ShoppableLandingPage;
  cart: CartContext;
  assignment?: BucketAssignment | undefined;
  attribution: CheckoutAttribution;
}

/** Bind hydrated offers to slots after selecting the action for the current visit. */
export function resolveShoppablePage({
  source,
  offers: hydrated,
  page,
  cart,
  assignment,
  attribution,
}: ShoppablePageRequest) {
  const variant = assignment?.assigned ? assignment : undefined;
  const approved = new Map(attribution.attributes.map(({ key, value }) => [key, value]));
  const sourceCode = approved.get("_archway_utm_source");
  const campaign = approved.get("_archway_utm_campaign");
  const bySlot = new Map(page.offerBindings.map((binding) => [binding.slotKey, binding]));
  const offers: HydratedOffer[] = [];
  for (const offer of variant?.isHoldout ? [] : hydrated) {
    const configured = bySlot.get(offer.slotKey);
    const policy = configured?.attributeBinding ?? offer.attributeBinding;
    if (policy === undefined) {
      offers.push(offer);
      continue;
    }
    const binding = AttributeBindingSchema.parse(policy);
    const fixed = configured?.customAttributes ?? offer.customAttributes ?? [];
    const attrs =
      binding.mode === "inherit_from_cart" ? inheritAttributes(fixed, binding, cart) : fixed;
    const missing =
      binding.requiredKeys?.filter(
        (key) => !attrs.some((attr) => attr.key === key && attr.value.trim()),
      ) ?? [];
    const resolved = { ...offer, attributeBinding: binding, customAttributes: attrs };
    if (binding.mode !== "requires_configuration") {
      if (!missing.length) {
        offers.push({ ...resolved, action: { type: "add" } });
        continue;
      }
      if (binding.missingPolicy === "error")
        throw new Error(`Missing offer attributes: ${missing.join(", ")}`);
      if (binding.missingPolicy !== "configure" && binding.missingPolicy !== "launch_configurator")
        continue;
    }
    const flow =
      resolveLandingPageFlowBinding(page.flowBindings ?? [], offer.slotKey, variant?.variantKey) ??
      binding;
    const { configuratorFlowKey, presetKey } = flow;
    if (!configuratorFlowKey) throw new Error("Missing configurator flow key");
    offers.push({
      ...resolved,
      action: {
        type: "configure",
        configuratorFlowKey,
        ...(presetKey && { presetKey }),
        attribution: {
          lpKey: page.key,
          ...(variant && { experimentKey: variant.experimentId, variantKey: variant.variantKey }),
          utm: {
            ...(sourceCode && { utm_source: sourceCode }),
            ...(campaign && { utm_campaign: campaign }),
          },
        },
      },
    });
  }
  return { offers, content: bindContent(source, offers) };
}
