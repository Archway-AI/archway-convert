import { formatSlot } from "../../slots";
import { blockSurfaceLabel } from "../config/block-builder";
import type { ConvertProfile } from "@archwayai/convert-config";
import { BlockSchema } from "@archwayai/convert-config/schema";
import { objects, type Json } from "../config/promo-builder";

type LandingPage = ConvertProfile["landingPages"][number];
export type Block = ConvertProfile["blocks"][number];

export const blockEditHref = (key: string) => `/blocks?edit=${encodeURIComponent(key)}`;

/** The first candidate that is a complete block, with every setting it leaves out filled in. */
export function readBlock(...candidates: readonly (Json | undefined)[]): Block | null {
  for (const candidate of candidates) {
    const parsed = BlockSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

/** The name a merchant would recognize: shopper-facing copy first, then the kind of block. */
export function blockPlace(block: Block) {
  const surface = blockSurfaceLabel(block.surface),
    slot = formatSlot(block.slot);
  return slot.startsWith(surface)
    ? slot
    : surface + ", " + slot.charAt(0).toLowerCase() + slot.slice(1);
}
export function blockTitle(block: Block, blocks?: readonly Block[]) {
  const title = shortTitle(block);
  const peers = blocks?.filter((b) => b.key !== block.key && shortTitle(b) === title);
  if (peers && !peers.length) return title;
  const place = blockPlace(block);
  return [
    title,
    place,
    ...(!peers || peers.some((b) => blockPlace(b) === place) ? [block.key] : []),
  ].join(" · ");
}
export function profileBlockTitle(block: Block, profile: Json) {
  return blockTitle(
    block,
    objects(profile["blocks"]).flatMap((entry) => readBlock(entry) ?? []),
  );
}
export function shortTitle(block: Block): string {
  switch (block.blockType) {
    case "callout_banner":
      return block.title;
    case "post_purchase_funnel":
      return block.steps[0]?.heading ?? "Post-purchase offer";
    case "smart_cart_progress_bar":
      return block.tiers.length && block.tiers.every((tier) => tier.rewardType === "free_shipping")
        ? "Free shipping bar"
        : "Progress bar";
    case "survey_card":
      return "Attribution survey";
    case "control_holdout":
      return block.label ?? "Comparison group (no offer)";
    default:
      return block.heading;
  }
}

/** Every ruleset a block draws offers from, including those on post-purchase steps. */
export function blockRulesetKeys(block: Block): string[] {
  const steps = block.blockType === "post_purchase_funnel" ? block.steps : [];
  const keys = [block.rulesetKey, ...steps.map((step) => step.rulesetKey)];
  return [...new Set(keys.filter((key) => key !== undefined))];
}

export interface Placement {
  readonly key: string;
  readonly label: string;
  /** The page that lists it. */
  readonly href: "/blocks" | "/landing-pages";
}

/** Maps a ruleset ID to its blocks and landing pages. */
export function placementsByRuleset(
  blocks: readonly Block[],
  landingPages: readonly LandingPage[],
): Record<string, Placement[]> {
  const usage = new Map<string, Placement[]>();
  const add = (id: string, placement: Placement) =>
    usage.set(id, [...(usage.get(id) ?? []), placement]);
  for (const block of blocks)
    for (const id of blockRulesetKeys(block))
      add(id, { key: block.key, label: blockTitle(block, blocks), href: "/blocks" });
  for (const page of landingPages)
    if (page.rulesetKey !== undefined)
      add(page.rulesetKey, {
        key: page.key,
        label: page.title || page.slug,
        href: "/landing-pages",
      });
  return Object.fromEntries(usage);
}
