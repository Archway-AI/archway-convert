import {
  parseFrontmatterData,
  splitFrontmatter,
  type FrontmatterData,
} from "@archwayai/cms-core/frontmatter";
import type { ProfileLandingPage } from "@archwayai/convert-config";
import { parseMdxToBlocks, type VBlock } from "@archwayai/mdx-blocks";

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
