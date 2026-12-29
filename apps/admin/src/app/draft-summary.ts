import {
  allStagedEdits,
  stagedDomains,
  type DraftDomain,
  type WorkspaceDraft,
} from "./draft-store";
/** How the banner names the page, list and entries of each part of a draft. */
export const domainNames = {
  promos: { page: "Promos", list: "promoPlacements", entry: "promo" },
  surveys: { page: "Surveys", list: "surveys", entry: "survey" },
  blocks: { page: "Blocks", list: "blocks", entry: "block" },
  landingPages: { page: "Landing pages", list: "landingPages", entry: "landing page" },
  rulesets: { page: "Offer rules", list: "rulesets", entry: "rule set" },
  experiments: { page: "Experiments", list: "experiments", entry: "experiment" },
} as const satisfies Record<DraftDomain, unknown>;

/** "A", "A and B" or "A, B and C". */
export const joinList = (items: readonly string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");

export function draftSource(draft: WorkspaceDraft | null) {
  const names = stagedDomains(draft).map((domain) => domainNames[domain]);
  return {
    kind: names.length === 1 ? `${names[0]!.entry} ` : "",
    pages: joinList(names.map(({ page }) => page)),
    lists: names.map(({ list }) => list),
  };
}

export function confirmDiscard(draft: WorkspaceDraft) {
  const count = allStagedEdits(draft).length;
  return window.confirm(
    `Discard all ${count} draft ${count === 1 ? "change" : "changes"} from ${draftSource(draft).pages}? This cannot be undone.`,
  );
}
