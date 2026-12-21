import type { ConvertProfile } from "@archwayai/convert-config";

type Block = ConvertProfile["blocks"][number];

/** The name a merchant would recognize: shopper-facing copy first, then the kind of block. */
export function blockTitle(block: Block): string {
  switch (block.blockType) {
    case "callout_banner":
      return block.title;
    case "post_purchase_funnel":
      return block.steps[0]?.heading ?? "Post-purchase offer";
    case "smart_cart_progress_bar":
      return "Progress bar";
    case "survey_card":
      return "Attribution survey";
    case "control_holdout":
      return block.label ?? "Control holdout (no offer)";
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
}

/** Ruleset id -> the blocks that use it. */
export function placementsByRuleset(blocks: readonly Block[]): Record<string, Placement[]> {
  const usage = new Map<string, Placement[]>();
  for (const block of blocks)
    for (const id of blockRulesetKeys(block))
      usage.set(id, [...(usage.get(id) ?? []), { key: block.key, label: blockTitle(block) }]);
  return Object.fromEntries(usage);
}
