// @vitest-environment happy-dom
import "./form-controls";
import { OverviewReport } from "../src/app/overview-report";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentSchema, parseConvertProfile } from "@archwayai/convert-config/schema";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
const pathname = vi.hoisted(() => vi.fn(() => "/"));
vi.mock("next/navigation", () => ({ usePathname: pathname, useRouter: () => router }));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import Experiments from "../src/app/experiments/page";
import Editor from "../src/app/config/editor";
import {
  buildExperiment,
  buildExperimentEntry,
  canQuickToggleStatus,
  CONCLUDED_MESSAGE,
  defaultExperimentSlot,
  duplicateExperiment,
  editableStatuses,
  experimentAdvancedSettings,
  experimentDefaults,
  experimentFormFromEntry,
  percentText,
  surfaces,
  type ExperimentForm,
} from "../src/app/config/experiment-builder";
import { objects, type Json } from "../src/app/config/promo-builder";
import {
  applyStagedDraft,
  conflictId,
  createDomainEdit,
  draftStorageKey,
  findBlock,
  findExperiment,
  findLandingPage,
  findPromo,
  findRuleset,
  findSurvey,
  hasExperimentChanges,
  parseDraft,
  readStoredDraft,
  reconcileDraftWithBaseline,
  revertStagedDraft,
  stageBlockBinding,
  stageDomainEdit,
  unstageDomainEdit,
  unstageExperimentEdit,
  withoutPublished,
  type DraftDomain,
  type WorkspaceDraft,
} from "../src/app/draft-store";
import { ExperimentPreview } from "../src/app/experiments/experiment-preview";
import { OverviewWorkspace } from "../src/app/experiments/overview-workspace";
import { reportRows } from "../src/app/overview-rows";
import { ConvertShell } from "../src/app/shell";
import type { LiveOverviewResponse } from "../src/live-data";
import { review } from "../src/plan";
import { sample } from "../src/sample";

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);
const D3 = "3".repeat(64);
const STORE = "2addbd77-1599-4bd3-953b-24a2e136b818";
const SCOPE = `live:${STORE}`;

const saved = findExperiment(sample as unknown as Json, "checkout-pair")!;
const pair = findBlock(sample as unknown as Json, "pair")!;
/** The sample store with a second checkout upsell block that no experiment uses. */
const spare: Json = { ...pair, key: "spare" };
delete spare["experimentKey"];
const parsed = parseConvertProfile({ ...sample, blocks: [...sample.blocks, spare] });
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
const profile = parsed.value;
const store = profile as unknown as Json;
const base = { version: 7, digest: D1, profile: store };

const withEntry = (from: Json, list: string, entry: Json, id = "key"): Json => ({
  ...from,
  [list]: [...objects(from[list]).filter((item) => item[id] !== entry[id]), entry],
});
const without = (from: Json, list: string, key: string): Json => ({
  ...from,
  [list]: objects(from[list]).filter((item) => item["key"] !== key),
});
const build = (existing: Json | undefined, change: Partial<ExperimentForm>, from = store) =>
  buildExperimentEntry(
    from,
    existing,
    { ...(existing ? experimentFormFromEntry(existing) : experimentDefaults), ...change },
    existing ?? null,
  );
function built(existing: Json | undefined, change: Partial<ExperimentForm>, from = store) {
  const result = build(existing, change, from);
  if (!result.ok) throw new Error(result.message);
  return result;
}
function refused(existing: Json | undefined, change: Partial<ExperimentForm>, from = store) {
  const result = build(existing, change, from);
  if (result.ok) throw new Error("Expected a problem");
  return result.message;
}
const concluded: Json = { ...saved, status: "concluded", winnerVariantKey: "treatment" };
const armsOf = (entry: Json) => objects(entry["variants"]);
const custom: Json = {
  ...saved,
  key: "three-way",
  surface: "cart",
  slot: "before_total",
  variants: [
    { variantKey: "control", weight: 34, isHoldout: true },
    { variantKey: "a", weight: 33 },
    { variantKey: "b", weight: 33, blockKey: "cart-offer" },
  ],
};

/** The sample store once nothing at checkout belongs to checkout-pair any more. */
const detached = () => {
  const { experimentKey: _owner, ...free } = findBlock(store, "pair")!;
  return withEntry(without(store, "blocks", "baseline"), "blocks", free);
};
const leftBehind = (keys: string) =>
  `Block ${keys} still belongs to this experiment at Checkout (after_items). Detach or remove that block before moving this experiment.`;

describe("experiment builder", () => {
  it("creates a valid draft in every location with its usual slot", () => {
    for (const [surface] of surfaces) {
      const { entry } = built(undefined, { surface, slot: defaultExperimentSlot(surface) });
      expect(ExperimentSchema.safeParse(entry).success, surface).toBe(true);
      expect(entry).toMatchObject({ surface, status: "draft" });
      expect(entry).not.toHaveProperty("guardrails");
    }
    expect(defaultExperimentSlot("post_purchase")).toBe("purchase.checkout.post-purchase.render");
  });

  it("round-trips every saved experiment unchanged", () => {
    const checked: Json = {
      ...saved,
      guardrails: { minExposuresPerArm: 100, minWinProbability: 0.955 },
    };
    for (const entry of [...objects(store["experiments"]), custom, checked]) {
      const from = withEntry(store, "experiments", entry);
      expect(built(entry, {}, from), String(entry["key"])).toEqual({ ok: true, entry });
    }
  });

  it("changes the split and keeps custom variants as they are", () => {
    const { entry } = built(saved, { treatmentWeight: "70" });
    expect(armsOf(entry).map(({ weight }) => weight)).toEqual([30, 70]);
    for (const treatmentWeight of ["0", "100", "50.5", ""]) refused(saved, { treatmentWeight });
    expect(built(custom, { name: "Renamed", treatmentWeight: "9" }).entry).toEqual({
      ...custom,
      name: "Renamed",
    });
    expect(experimentAdvancedSettings(custom)).toEqual([
      "custom variants",
      "block cart-offer for b",
    ]);
  });

  it("converts promotion checks exactly, and keeps, changes or clears them", () => {
    for (const [text, value] of [
      ["95", 0.95],
      ["95.5", 0.955],
      ["57", 0.57],
      ["99.99", 0.9999],
      ["0", 0],
      ["100", 1],
    ] as const) {
      const { entry } = built(saved, { minWinProbabilityPct: text });
      expect(entry["guardrails"]).toEqual({ minWinProbability: value });
      expect(percentText(value)).toBe(text);
    }
    for (const minWinProbabilityPct of ["101", "95.555", "-1", "high"])
      expect(refused(saved, { minWinProbabilityPct })).toContain("from 0 to 100");
    for (const minExposuresPerArm of ["1.5", "10000001", "-1"])
      refused(saved, { minExposuresPerArm });

    const guarded = built(saved, { minExposuresPerArm: "1000", minConversionsPerArm: "50" }).entry;
    expect(guarded["guardrails"]).toEqual({ minExposuresPerArm: 1000, minConversionsPerArm: 50 });
    expect(built(guarded, { minConversionsPerArm: "" }).entry["guardrails"]).toEqual({
      minExposuresPerArm: 1000,
    });
    const cleared = built(guarded, { minExposuresPerArm: "", minConversionsPerArm: "" }).entry;
    expect(cleared).not.toHaveProperty("guardrails");

    // The guided builder does not show the checks, so it leaves them out.
    const {
      minExposuresPerArm: _a,
      minConversionsPerArm: _b,
      minWinProbabilityPct: _c,
      ...form
    } = experimentFormFromEntry(guarded);
    const result = buildExperiment(withEntry(store, "experiments", guarded), form);
    if (!result.ok) throw new Error(result.message);
    expect(findExperiment(result.profile, "checkout-pair")).toEqual(guarded);
  });

  it("needs a block to run at checkout, and patches that block with it", () => {
    const running = { key: "fresh", status: "running" } as const;
    expect(refused(undefined, running)).toContain("must bind an enabled checkout upsell block");
    const { entry, blockPatch } = built(undefined, { ...running, blockKey: "spare" });
    expect(armsOf(entry)[1]).toMatchObject({ variantKey: "treatment", blockKey: "spare" });
    expect(blockPatch).toEqual({
      key: "spare",
      entry: { ...spare, experimentKey: "fresh" },
      base: findBlock(store, "spare"),
    });
    expect(refused(undefined, { ...running, blockKey: "pair" })).toContain(
      "Block pair is already bound to experiment checkout-pair.",
    );
    const off = withEntry(store, "blocks", { ...findBlock(store, "spare"), enabled: false });
    expect(refused(undefined, { ...running, blockKey: "spare" }, off)).toContain("enabled upsell");
    expect(built(saved, {}).blockPatch).toBeUndefined();
    expect(refused(saved, {}, without(store, "blocks", "pair"))).toContain("no longer exists");
  });

  it("lets go of checkout blocks when the experiment moves", () => {
    const { entry, blockPatch } = built(
      saved,
      { surface: "cart", slot: "before_total" },
      detached(),
    );
    expect(armsOf(entry).every((arm) => !("blockKey" in arm))).toBe(true);
    expect(blockPatch).toBeUndefined();
  });

  it("stays where it is while a block there still belongs to it", () => {
    const cart = { surface: "cart", slot: "before_total" } as const;
    expect(refused(saved, cart)).toBe(leftBehind("pair, baseline"));
    expect(refused(saved, { slot: "after_shipping", blockKey: "" })).toBe(
      leftBehind("pair, baseline"),
    );
    // Detaching the offer is not enough, because a control holdout always has an experiment.
    const { experimentKey: _owner, ...free } = findBlock(store, "pair")!;
    expect(refused(saved, cart, withEntry(store, "blocks", free))).toBe(leftBehind("baseline"));
    expect(refused(saved, cart, without(store, "blocks", "baseline"))).toBe(leftBehind("pair"));
    // Moving is fine once the blocks have moved as well.
    const blocks = objects(store["blocks"]).map((block) =>
      block["experimentKey"] === "checkout-pair" ? { ...block, slot: "after_shipping" } : block,
    );
    const { entry } = built(saved, { slot: "after_shipping" }, { ...store, blocks });
    expect(armsOf(entry).map(({ blockKey }) => blockKey)).toEqual(["baseline", "pair"]);
  });

  it("only runs when every treatment can show the block it names", () => {
    const own = { ...findBlock(store, "spare"), experimentKey: "checkout-pair" };
    const off = { ...findBlock(store, "pair"), enabled: false };
    const from = withEntry(withEntry(store, "blocks", own), "blocks", off);
    // Another enabled block of the same experiment does not replace the one that is named.
    expect(refused(saved, {}, from)).toContain("needs block pair, but it is turned off");
    expect(canQuickToggleStatus(from, { ...saved, status: "paused" })).toBeNull();
  });

  it("keeps an experiment on landing pages while one uses it", () => {
    const studio = findExperiment(store, "studio-edit")!;
    expect(refused(studio, { surface: "cart", slot: "before_total" })).toBe(
      "Landing page studio uses this experiment. Keep Location as Landing page, or detach it from the landing page first.",
    );
    built(
      studio,
      { surface: "cart", slot: "before_total" },
      without(store, "landingPages", "studio"),
    );
  });

  it("checks a slot once it is new or changed", () => {
    for (const surface of ["checkout", "thank_you", "order_status"] as const)
      refused(undefined, { surface, slot: "Not a slot" });
    refused(undefined, { surface: "post_purchase", slot: "after_items" });
    const legacy = { ...saved, status: "draft", slot: "Legacy Slot" };
    expect(built(legacy, { name: "Kept", blockKey: "" }).entry["slot"]).toBe("Legacy Slot");
    refused(legacy, { slot: "Other Slot", blockKey: "" });
  });

  it("never edits or chooses a concluded experiment", () => {
    expect(editableStatuses.map(([status]) => status)).toEqual([
      "draft",
      "running",
      "paused",
      "archived",
    ]);
    expect(refused(saved, { status: "concluded" })).toContain("Promote a winner");
    expect(refused(concluded, { status: "running" })).toBe(CONCLUDED_MESSAGE);
    // A draft from before the winner was promoted cannot reopen the test either.
    const form = experimentFormFromEntry(saved);
    expect(buildExperimentEntry(store, saved, form, concluded)).toMatchObject({ ok: false });
  });

  it("offers a quick status change only where nothing has to be reviewed", () => {
    const toggle = (change: Json, from = store) =>
      canQuickToggleStatus(from, { ...saved, ...change });
    expect(toggle({})).toEqual({ action: "pause", targetStatus: "paused" });
    expect(toggle({ status: "paused" })).toEqual({ action: "resume", targetStatus: "running" });
    expect(toggle({ status: "paused" }, without(store, "blocks", "pair"))).toBeNull();
    expect(
      toggle({ status: "paused", surface: "cart" }, without(store, "blocks", "pair")),
    ).not.toBe(null);
    for (const status of ["draft", "archived", "concluded"]) expect(toggle({ status })).toBeNull();
  });

  it("duplicates into a draft that shares nothing with the original", () => {
    const copy = duplicateExperiment(concluded, ["checkout-pair", "checkout-pair-copy"]);
    expect(copy).toMatchObject({
      key: "checkout-pair-copy-2",
      name: "Checkout pairings (copy)",
      status: "draft",
    });
    expect(copy).not.toHaveProperty("winnerVariantKey");
    expect(armsOf(copy).some((arm) => "blockKey" in arm)).toBe(false);
    expect(armsOf(saved)[1]).toHaveProperty("blockKey", "pair");
    expect(armsOf(duplicateExperiment(custom, []))[2]).toHaveProperty("blockKey", "cart-offer");
    const long = duplicateExperiment({ ...saved, key: "k".repeat(128), name: "n".repeat(120) }, []);
    expect(ExperimentSchema.safeParse(long).success).toBe(true);
    expect(long["name"]).toMatch(/ \(copy\)$/);
  });
});

const edits: Readonly<Record<DraftDomain, readonly [Json, Json]>> = (() => {
  const promo = findPromo(store, "tableware-restock")!;
  const survey = findSurvey(store, "discovery")!;
  const block = findBlock(store, "care")!;
  const page = findLandingPage(store, "studio")!;
  const ruleset = findRuleset(store, "pairings")!;
  return {
    promos: [{ ...promo, heading: "Edited promo" }, promo],
    surveys: [{ ...survey, prompt: "Edited survey?" }, survey],
    blocks: [{ ...block, title: "Edited block" }, block],
    landingPages: [{ ...page, title: "Edited page" }, page],
    rulesets: [{ ...ruleset, name: "Edited ruleset" }, ruleset],
    experiments: [{ ...saved, name: "Edited experiment" }, saved],
  };
})();
const ALL = Object.keys(edits) as DraftDomain[];
const draftOf = (...domains: DraftDomain[]) =>
  domains.reduce<WorkspaceDraft | null>(
    (draft, domain) =>
      stageDomainEdit(draft, domain, base, createDomainEdit(domain, ...edits[domain])),
    null,
  )!;
const stage = (entry: Json, before: Json | null, draft: WorkspaceDraft | null = null) =>
  stageDomainEdit(draft, "experiments", base, createDomainEdit("experiments", entry, before))!;
/** A new running experiment together with the block it is bound to. */
const boundDraft = () => {
  const { entry } = built(undefined, { key: "fresh", status: "running", blockKey: "spare" });
  return stageBlockBinding(stage(entry, null), base, "spare", "fresh")!;
};
const live = (from: Json) => ({ version: 8, digest: D2, profile: from });

const liveWith = (over: Json) => live(withEntry(store, "experiments", { ...saved, ...over }));

describe("experiment drafts", () => {
  it("stages by status and applies only what changed", () => {
    const draft = draftOf("experiments");
    expect(draft.experiments["checkout-pair"]!.changedFields).toEqual({
      name: "Edited experiment",
    });
    const paused = withEntry(store, "experiments", { ...saved, status: "paused" });
    expect(findExperiment(applyStagedDraft(paused, draft), "checkout-pair")).toEqual({
      ...saved,
      status: "paused",
      name: "Edited experiment",
    });
  });

  it("takes a new experiment back out together with its block binding", () => {
    const draft = boundDraft();
    expect(findBlock(applyStagedDraft(store, draft), "spare")).toHaveProperty(
      "experimentKey",
      "fresh",
    );
    expect(unstageExperimentEdit(draft, "fresh", store)).toBeNull();

    // Other changes to the block stay.
    const block = findBlock(store, "spare")!;
    const edited = stageDomainEdit(
      draft,
      "blocks",
      base,
      createDomainEdit("blocks", { ...block, heading: "Mine", experimentKey: "fresh" }, block),
    );
    const left = unstageExperimentEdit(edited, "fresh", store)!;
    expect(left.experiments).toEqual({});
    expect(left.blocks["spare"]!.entry).toEqual({ ...block, heading: "Mine" });
  });

  it("releases a block that only the draft had bound to a published experiment", () => {
    const { entry } = built(saved, { blockKey: "spare" });
    const draft = stageBlockBinding(stage(entry, saved), base, "spare", "checkout-pair");
    expect(hasExperimentChanges(draft, base, "checkout-pair")).toBe(true);
    expect(unstageExperimentEdit(draft, "checkout-pair", store)).toBeNull();
  });

  it("merges unrelated live changes and asks about the rest", () => {
    const draft = draftOf("experiments");
    expect(reconcileDraftWithBaseline(draft, liveWith({ status: "paused" }))).toMatchObject({
      status: "reapplicable",
    });
    expect(reconcileDraftWithBaseline(draft, liveWith({ name: "Live" }))).toMatchObject({
      conflicts: [{ domain: "experiments", key: "checkout-pair", field: "name" }],
    });
  });

  it("never restarts a test that was concluded in the store", () => {
    const draft = stage({ ...saved, status: "paused" }, saved);
    const done = live(withEntry(store, "experiments", concluded));
    const result = reconcileDraftWithBaseline(draft, done);
    if (result.status !== "conflict") throw new Error("Expected a conflict");
    const [conflict] = result.conflicts;
    expect(conflict).toMatchObject({ field: "*", blocked: CONCLUDED_MESSAGE });
    const id = conflictId(conflict!);
    expect(reconcileDraftWithBaseline(draft, done, { [id]: "draft" }).status).toBe("conflict");
    expect(reconcileDraftWithBaseline(draft, done, { [id]: "live" }).status).not.toBe("conflict");
  });

  it("reports references that the store broke, and dropping the experiment settles them", () => {
    const draft = boundDraft();
    const result = reconcileDraftWithBaseline(draft, live(without(store, "blocks", "spare")));
    if (result.status !== "conflict") throw new Error("Expected a conflict");
    expect(result.conflicts.length).toBeGreaterThan(0);

    const studio = findExperiment(store, "studio-edit")!;
    const pageless = without(store, "landingPages", "studio");
    const { entry } = built(studio, { surface: "cart", slot: "before_total" }, pageless);
    const moved = reconcileDraftWithBaseline(stage(entry, studio), live(store));
    expect(moved).toMatchObject({
      conflicts: [{ key: "studio-edit", blocked: expect.stringContaining("Landing page studio") }],
    });
    if (moved.status !== "conflict") throw new Error("Expected a conflict");
    const choices = { [conflictId(moved.conflicts[0]!)]: "live" as const };
    expect(reconcileDraftWithBaseline(stage(entry, studio), live(store), choices).status).toBe(
      "reapplicable",
    );
  });

  it("asks when the block of a drafted experiment is removed from the store", () => {
    const { entry } = built(saved, { treatmentWeight: "70" });
    const gone = reconcileDraftWithBaseline(
      stage(entry, saved),
      live(without(store, "blocks", "pair")),
    );
    expect(gone).toMatchObject({
      status: "conflict",
      conflicts: [{ key: "checkout-pair", blocked: expect.stringContaining("Block pair") }],
    });
  });

  it("drops only the entry it was asked about when other parts share its key", () => {
    const block = findBlock(store, "care")!;
    const shared = stageDomainEdit(
      stage({ ...saved, key: "care" }, null),
      "blocks",
      base,
      createDomainEdit("blocks", { ...block, title: "Mine" }, block),
    )!;
    const gone = live(without(store, "blocks", "care"));
    const result = reconcileDraftWithBaseline(shared, gone, { "blocks:care:*": "live" });
    expect(result.draft.experiments).toHaveProperty("care");
    expect(result.draft.blocks).toEqual({});
  });

  it("reverts, clears published edits and reads drafts from before experiments", () => {
    const draft = draftOf(...ALL);
    const applied = applyStagedDraft(store, draft);
    expect(revertStagedDraft(applied, draft, store)).toEqual({ ok: true, profile: store });
    const renamed = structuredClone(applied);
    findExperiment(renamed, "checkout-pair")!["key"] = "renamed";
    expect(revertStagedDraft(renamed, draft, store)).toMatchObject({
      ok: false,
      unresolved: [{ domain: "experiments", key: "checkout-pair", matches: 0 }],
    });
    expect(withoutPublished(draft, applied)).toBeNull();
    const { experiments: _none, ...older } = draftOf("blocks");
    expect(parseDraft(JSON.stringify(older))).toEqual(draftOf("blocks"));
    expect(parseDraft(JSON.stringify(draft))).toEqual(draft);
    const { status: _status, ...unfinished } = saved;
    const bad = { ...draft.experiments["checkout-pair"], entry: unfinished };
    for (const experiments of [[], "x", { "checkout-pair": bad }])
      expect(parseDraft(JSON.stringify({ ...draft, experiments }))).toBeNull();
  });
});

const blockEdit = (key: string, change: Json, draft: WorkspaceDraft | null = null) => {
  const before = findBlock(store, key) ?? null;
  const current = draft?.blocks[key]?.entry ?? before;
  const entry = Object.fromEntries(
    Object.entries({ ...current, ...change }).filter(([, value]) => value !== undefined),
  );
  return stageDomainEdit(draft, "blocks", base, createDomainEdit("blocks", entry, before))!;
};
/** checkout-pair switched to the spare block, as saving it in the editor stages it. */
const switched = (draft: WorkspaceDraft | null = null) =>
  stageBlockBinding(
    stage(built(saved, { blockKey: "spare" }).entry, saved, draft),
    base,
    "spare",
    "checkout-pair",
  )!;
const conflictsOf = (...args: Parameters<typeof reconcileDraftWithBaseline>) => {
  const result = reconcileDraftWithBaseline(...args);
  return result.status === "conflict" ? result.conflicts : [];
};
const liveBlock = (key: string, change: Json) =>
  live(withEntry(store, "blocks", { ...findBlock(store, key), ...change }));

describe("checkout treatment bindings in Review", () => {
  it("catches a switch whose new block was taken back out of the draft", () => {
    const draft = unstageDomainEdit(switched(), "blocks", "spare")!;
    const conflicts = conflictsOf(draft, base);
    expect(conflicts).toMatchObject([
      {
        domain: "experiments",
        key: "checkout-pair",
        field: "*",
        blocked:
          "Running experiment checkout-pair needs block spare, but it is not assigned to this experiment.",
      },
    ]);
    const id = conflictId(conflicts[0]!);
    // It can only be dropped, never kept.
    expect(conflictsOf(draft, base, { [id]: "draft" })).toHaveLength(1);
    const dropped = reconcileDraftWithBaseline(draft, base, { [id]: "live" });
    expect(dropped).toMatchObject({ status: "reapplicable", draft: { experiments: {} } });
  });

  it("catches a block that the store turned off while the split was drafted", () => {
    const draft = stage(built(saved, { treatmentWeight: "70" }).entry, saved);
    expect(conflictsOf(draft, liveBlock("pair", { enabled: false }))).toMatchObject([
      {
        key: "checkout-pair",
        blocked: expect.stringContaining("block pair, but it is turned off"),
      },
    ]);
  });

  it("points to the block edit that breaks a renamed experiment, and keeps the name", () => {
    const draft = blockEdit(
      "pair",
      { enabled: false, heading: "Mine" },
      stage({ ...saved, name: "Renamed" }, saved),
    );
    const conflicts = conflictsOf(draft, base);
    expect(conflicts).toMatchObject([
      { domain: "blocks", key: "pair", field: "enabled", blocked: expect.any(String) },
    ]);
    const id = conflictId(conflicts[0]!);
    expect(conflictsOf(draft, base, { [id]: "draft" })).toHaveLength(1);
    const result = reconcileDraftWithBaseline(draft, base, { [id]: "live" });
    expect(result.status).toBe("reapplicable");
    expect(result.draft.experiments["checkout-pair"]!.changedFields).toEqual({ name: "Renamed" });
    expect(result.draft.blocks["pair"]!.changedFields).toEqual({ heading: "Mine" });
  });

  it("catches a block that the store gave to another experiment", () => {
    const rival = { ...saved, key: "rival", name: "Rival", status: "draft" };
    const taken = live(
      withEntry(liveBlock("spare", { experimentKey: "rival" }).profile, "experiments", rival),
    );
    const draft = switched();
    expect(conflictsOf(draft, taken)).toMatchObject([
      { domain: "blocks", key: "spare", field: "experimentKey" },
      // The experiment is reported as soon as the block is settled.
    ]);
    const choices = { "blocks:spare:experimentKey": "live" as const };
    const conflicts = conflictsOf(draft, taken, choices);
    expect(conflicts).toMatchObject([
      {
        domain: "experiments",
        key: "checkout-pair",
        blocked: expect.stringContaining("it belongs to experiment rival"),
      },
    ]);
    const all = { ...choices, "experiments:checkout-pair:*": "live" as const };
    expect(reconcileDraftWithBaseline(draft, taken, all)).toMatchObject({
      status: "reapplicable",
      draft: { experiments: {}, blocks: {} },
    });
  });

  it("flags a block edit that breaks an experiment nobody edited", () => {
    for (const [change, setting] of [
      [{ enabled: false }, "enabled"],
      [{ experimentKey: undefined }, "experimentKey"],
      [{ slot: "after_shipping" }, "slot"],
      [{ enabled: false, slot: "after_shipping" }, "*"],
    ] as const)
      expect(conflictsOf(blockEdit("pair", change), base), setting).toMatchObject([
        {
          domain: "blocks",
          key: "pair",
          field: setting,
          blocked: expect.stringContaining("checkout-pair"),
        },
      ]);
    const bound = blockEdit("spare", { experimentKey: "checkout-pair" });
    expect(conflictsOf(bound, base)).toEqual([]);
    expect(conflictsOf(blockEdit("pair", { heading: "Mine" }), base)).toEqual([]);
  });

  it("needs an enabled block of its own when no variant names one", () => {
    const unnamed = { ...saved, variants: armsOf(saved).map(({ blockKey: _key, ...arm }) => arm) };
    const from = { ...base, profile: withEntry(store, "experiments", unnamed) };
    expect(conflictsOf(stage({ ...unnamed, name: "Mine" }, unnamed), from)).toEqual([]);
    expect(conflictsOf(blockEdit("pair", { enabled: false }), from)).toMatchObject([
      { key: "pair", blocked: expect.stringContaining("an enabled checkout upsell block") },
    ]);
  });

  it("refuses to move an experiment while blocks stay behind", () => {
    const { experimentKey: _owner, ...free } = findBlock(store, "pair")!;
    const moved = {
      ...saved,
      surface: "cart",
      slot: "before_total",
      variants: armsOf(saved).map(({ blockKey: _key, ...arm }) => arm),
    };
    const draft = stage(moved, saved);
    for (const [from, keys] of [
      [store, "pair, baseline"],
      [withEntry(store, "blocks", free), "baseline"],
    ] as const)
      expect(conflictsOf(draft, live(from))).toMatchObject([
        {
          key: "checkout-pair",
          field: "*",
          blocked: expect.stringContaining(`Block ${keys} still`),
        },
      ]);
    const clear = live(withEntry(without(store, "blocks", "baseline"), "blocks", free));
    expect(conflictsOf(draft, clear)).toEqual([]);
  });
});

describe("blocks that saving an experiment binds", () => {
  it("are released when a concluded experiment is dropped, with their other edits kept", () => {
    const draft = blockEdit("spare", { heading: "Mine" }, switched());
    const done = live(withEntry(store, "experiments", concluded));
    const result = reconcileDraftWithBaseline(draft, done, {
      "experiments:checkout-pair:*": "live",
    });
    expect(result.status).toBe("reapplicable");
    expect(result.draft.experiments).toEqual({});
    expect(result.draft.blocks["spare"]!.changedFields).toEqual({ heading: "Mine" });
  });

  it("are released when only the drafted split is given up", () => {
    const draft = switched(stage({ ...saved, name: "Mine" }, saved));
    const entry = { ...draft.experiments["checkout-pair"]!.entry, name: "Mine" };
    const other = liveWith({ variants: built(saved, { treatmentWeight: "20" }).entry["variants"] });
    const result = reconcileDraftWithBaseline(stage(entry, saved, draft), other, {
      "experiments:checkout-pair:variants": "live",
    });
    expect(result.status).toBe("reapplicable");
    expect(result.draft.blocks).toEqual({});
    expect(result.draft.experiments["checkout-pair"]).toMatchObject({
      changedFields: { name: "Mine" },
    });
    expect(result.draft.experiments["checkout-pair"]).not.toHaveProperty("autoBound");
  });

  it("get back an unbinding made on Blocks, also when binding again matched the store", () => {
    for (const heading of ["Mine", pair["heading"]]) {
      const unbound = blockEdit("pair", { heading, experimentKey: undefined });
      // Saving the split binds pair to its own experiment again.
      const { entry, blockPatch } = built(
        saved,
        { treatmentWeight: "70" },
        applyStagedDraft(store, unbound),
      );
      expect(blockPatch).toMatchObject({ key: "pair" });
      const draft = stageBlockBinding(stage(entry, saved, unbound), base, "pair", "checkout-pair")!;
      expect(draft.experiments["checkout-pair"]!.autoBound).toEqual({
        blockKey: "pair",
        previousExperimentKey: null,
      });
      expect(conflictsOf(draft, base)).toEqual([]);
      expect(unstageExperimentEdit(draft, "checkout-pair", store)!.blocks).toEqual(unbound.blocks);
      // Undoing the edit itself has the same effect as removing the draft.
      const undone = stageDomainEdit(
        draft,
        "experiments",
        base,
        createDomainEdit("experiments", saved, saved),
      );
      expect(undone!.blocks).toEqual(unbound.blocks);
    }
  });

  it("are forgotten once the whole block edit is dropped", () => {
    const unbound = blockEdit("pair", { heading: "Mine", experimentKey: undefined });
    const weighted = stage(built(saved, { treatmentWeight: "70" }).entry, saved, unbound);
    const bound = stageBlockBinding(weighted, base, "pair", "checkout-pair")!;
    const viaBlocks = unstageDomainEdit(bound, "blocks", "pair")!;
    const broken = blockEdit("pair", { enabled: false, slot: "after_shipping" }, bound);
    const viaReview = reconcileDraftWithBaseline(broken, base, { "blocks:pair:*": "live" });
    expect(viaReview.status).toBe("reapplicable");
    for (const draft of [viaBlocks, viaReview.draft]) {
      expect(draft.blocks).toEqual({});
      expect(unstageExperimentEdit(draft, "checkout-pair", store)).toBeNull();
    }
  });

  it("are left to the store once it made the same binding", () => {
    const newer = liveBlock("spare", { experimentKey: "checkout-pair" });
    const { status, draft } = reconcileDraftWithBaseline(switched(), newer);
    expect(status).toBe("reapplicable");
    expect(unstageExperimentEdit(draft, "checkout-pair", newer.profile)).toBeNull();
  });

  it("survive another save and storage, and reject malformed records", () => {
    const draft = switched();
    const again = stage(
      { ...draft.experiments["checkout-pair"]!.entry, status: "paused" },
      saved,
      draft,
    );
    const autoBound = { blockKey: "spare", previousExperimentKey: null };
    expect(again.experiments["checkout-pair"]!.autoBound).toEqual(autoBound);
    expect(parseDraft(JSON.stringify(again))).toEqual(again);
    const edit = again.experiments["checkout-pair"]!;
    for (const bad of [
      null,
      "spare",
      {},
      { blockKey: "spare" },
      { ...autoBound, blockKey: "Not a key" },
      { ...autoBound, previousExperimentKey: 7 },
      { ...autoBound, extra: true },
    ]) {
      const experiments = { "checkout-pair": { ...edit, autoBound: bad } };
      expect(parseDraft(JSON.stringify({ ...again, experiments })), JSON.stringify(bad)).toBeNull();
    }
    const blocks = { spare: { ...again.blocks["spare"], autoBound } };
    expect(parseDraft(JSON.stringify({ ...again, blocks }))).toBeNull();
  });
});

/** pair unbound on Blocks, then bound again by renaming checkout-pair, which matches the store. */
const rebound = () => {
  const unbound = blockEdit("pair", { experimentKey: undefined });
  const { entry } = built(saved, { name: "Renamed" }, applyStagedDraft(store, unbound));
  return stageBlockBinding(stage(entry, saved, unbound), base, "pair", "checkout-pair")!;
};

describe("Codex R2 binding regressions", () => {
  it("refuses to drop a custom treatment's missing block on rename", () => {
    const threeWay: Json = {
      ...saved,
      variants: [
        { variantKey: "control_holdout", weight: 34, isHoldout: true, blockKey: "baseline" },
        { variantKey: "a", weight: 33, blockKey: "pair" },
        { variantKey: "b", weight: 33, blockKey: "spare" },
      ],
    };
    const gone = without(store, "blocks", "spare");
    expect(refused(threeWay, { name: "Renamed" }, gone)).toBe(
      "Block spare used by variant b no longer exists. Update variants in Source JSON.",
    );
    const owned = withEntry(store, "blocks", { ...spare, experimentKey: "checkout-pair" });
    expect(armsOf(built(threeWay, { name: "Renamed" }, owned).entry)).toEqual(armsOf(threeWay));
  });

  it("shows a saved thank-you survey binding without offering to reassign it", async () => {
    const thanks = {
      key: "thanks",
      name: "Survey card",
      surface: "thank_you",
      slot: "thank_you_after_details",
      status: "draft",
      variants: [
        { variantKey: "control", weight: 50, isHoldout: true },
        { variantKey: "treatment", weight: 50, blockKey: "source" },
      ],
    };
    const fixture = parseConvertProfile({
      ...sample,
      experiments: [...sample.experiments, thanks],
    });
    if (!fixture.ok) throw new Error(fixture.errors.join(" "));
    await mount(page({ profile: fixture.value, initialEditKey: "thanks" }));
    expect(shown("form")).toContain("Offer block for version B");
    expect(shown("form")).toContain("Attribution survey");
  });

  it("keeps an unbinding made on Blocks when an unrelated block conflict is dropped", () => {
    const draft = rebound();
    expect(draft.blocks).toEqual({});
    const disabled = blockEdit("pair", { enabled: false }, draft);
    const result = reconcileDraftWithBaseline(disabled, base, { "blocks:pair:enabled": "live" });
    expect(result.status).toBe("reapplicable");
    expect(result.draft.experiments["checkout-pair"]!.autoBound).toEqual({
      blockKey: "pair",
      previousExperimentKey: null,
    });
    const left = unstageExperimentEdit(result.draft, "checkout-pair", store)!;
    expect(left.blocks["pair"]!.removedFields).toContain("experimentKey");
  });

  it("never undoes a block bound again by hand on Blocks", () => {
    const cleared = blockEdit("spare", { experimentKey: undefined }, switched());
    expect(cleared.blocks).toEqual({});
    expect(cleared.experiments["checkout-pair"]).not.toHaveProperty("autoBound");
    const manual = blockEdit("spare", { experimentKey: "checkout-pair", heading: "Mine" }, cleared);
    const left = unstageExperimentEdit(manual, "checkout-pair", store)!;
    expect(left.blocks["spare"]!.entry).toMatchObject({
      heading: "Mine",
      experimentKey: "checkout-pair",
    });
  });

  it("rejects stored bindings the experiment could not have made", () => {
    const draft = switched();
    const edit = draft.experiments["checkout-pair"]!;
    const withBinding = (autoBound: Json) => ({
      ...draft,
      experiments: { "checkout-pair": { ...edit, autoBound } },
    });
    for (const bad of [
      { blockKey: "pair", previousExperimentKey: null },
      { blockKey: "spare", previousExperimentKey: "checkout-pair" },
    ])
      expect(parseDraft(JSON.stringify(withBinding(bad))), JSON.stringify(bad)).toBeNull();
    const block = draft.blocks["spare"]!;
    const taken = createDomainEdit(
      "blocks",
      { ...block.entry, experimentKey: "cart-pair" },
      block.baseEntry,
    );
    expect(parseDraft(JSON.stringify({ ...draft, blocks: { spare: taken } }))).toBeNull();
    const cart = { ...edit, entry: { ...edit.entry, surface: "cart", slot: "before_total" } };
    expect(
      parseDraft(JSON.stringify({ ...draft, experiments: { "checkout-pair": cart } })),
    ).toBeNull();
    // Binding pair again matched the store, so no block edit is left to check against.
    const matched = rebound();
    expect(parseDraft(JSON.stringify(matched))).toEqual(matched);
  });
});

/** `rebound()` with an independent heading edit on the bound block. */
const reboundWithHeading = () => {
  const unbound = blockEdit("pair", { heading: "Mine", experimentKey: undefined });
  const { entry } = built(saved, { name: "Renamed" }, applyStagedDraft(store, unbound));
  return stageBlockBinding(stage(entry, saved, unbound), base, "pair", "checkout-pair")!;
};
const restored = (draft: WorkspaceDraft | null) => parseDraft(JSON.stringify(draft));

describe("Codex R3 binding regressions", () => {
  it("keeps a rebased draft whose block the store paused and unbound", () => {
    const draft = reboundWithHeading();
    expect(draft.experiments["checkout-pair"]!.autoBound).toBeDefined();
    const paused = withEntry(
      liveBlock("pair", { experimentKey: undefined }).profile,
      "experiments",
      { ...saved, status: "paused" },
    );
    const result = reconcileDraftWithBaseline(draft, live(paused));
    expect(result.status).toBe("reapplicable");
    expect(result.draft.blocks["pair"]!.changedFields).toEqual({ heading: "Mine" });
    expect(result.draft.experiments["checkout-pair"]!.changedFields).toEqual({ name: "Renamed" });
    expect(restored(result.draft)).toEqual(result.draft);
    expect(result.draft.experiments["checkout-pair"]).not.toHaveProperty("autoBound");
  });

  it("keeps a rebased draft whose block the store moved to the holdout", () => {
    const draft = reboundWithHeading();
    const variants = armsOf(saved).map((variant) => ({
      ...variant,
      blockKey: variant["isHoldout"] === true ? "pair" : "spare",
    }));
    const moved = withEntry(
      liveBlock("spare", { experimentKey: "checkout-pair" }).profile,
      "experiments",
      { ...saved, variants },
    );
    const result = reconcileDraftWithBaseline(draft, live(moved));
    expect(result.status).toBe("reapplicable");
    expect(result.draft.experiments["checkout-pair"]!.changedFields).toEqual({ name: "Renamed" });
    expect(restored(result.draft)).toEqual(result.draft);
    expect(result.draft.experiments["checkout-pair"]).not.toHaveProperty("autoBound");
  });

  it("keeps what is left after a partial publish storable", () => {
    const draft = reboundWithHeading();
    const applied = applyStagedDraft(store, draft);
    // Only the block was published.
    const blockOnly = withEntry(store, "blocks", findBlock(applied, "pair")!);
    const left = withoutPublished(draft, blockOnly)!;
    expect(left.blocks).toEqual({});
    expect(restored(left)).toEqual(left);
    // The block was published and then given to another experiment.
    const taken = withEntry(store, "blocks", {
      ...findBlock(applied, "pair")!,
      experimentKey: "cart-pair",
    });
    const rest = withoutPublished(draft, taken)!;
    expect(restored(rest)).toEqual(rest);
  });
});

describe("Codex R4 binding regressions", () => {
  it("keeps a rebased draft storable after a heading edit on the block the store unbound", () => {
    const draft = rebound();
    expect(draft.blocks).toEqual({});
    const paused = withEntry(
      liveBlock("pair", { experimentKey: undefined }).profile,
      "experiments",
      { ...saved, status: "paused" },
    );
    const fresh = live(paused);
    const result = reconcileDraftWithBaseline(draft, fresh);
    expect(result.status).toBe("reapplicable");
    expect(result.draft.experiments["checkout-pair"]).not.toHaveProperty("autoBound");
    const before = findBlock(paused, "pair")!;
    const next = stageDomainEdit(
      result.draft,
      "blocks",
      fresh,
      createDomainEdit("blocks", { ...before, heading: "Mine" }, before),
    )!;
    expect(next.blocks["pair"]!.changedFields).toEqual({ heading: "Mine" });
    expect(next.experiments["checkout-pair"]!.changedFields).toEqual({ name: "Renamed" });
    expect(restored(next)).toEqual(next);
  });

  it("drops a stale binding when any block edit is staged", () => {
    const draft = rebound();
    // A binding left over from before a rebase, as an older session may have stored it.
    const unbound = findBlock(store, "pair")!;
    const { experimentKey: _owner, ...free } = unbound;
    const next = stageDomainEdit(
      draft,
      "blocks",
      base,
      createDomainEdit("blocks", { ...free, heading: "Mine" }, free),
    )!;
    expect(next.experiments["checkout-pair"]).not.toHaveProperty("autoBound");
    expect(restored(next)).toEqual(next);
  });

  it("never binds a block when renaming a Thank-you page experiment", () => {
    const offer: Json = {
      key: "ty-offer",
      surface: "thank_you",
      slot: "thank_you_after_details",
      blockType: "upsell_offer",
      heading: "One more thing",
      ctaLabel: "Add",
      rulesetKey: "pairings",
      maxItems: 1,
    };
    const thanks: Json = {
      key: "ty-test",
      name: "Thank-you offer",
      surface: "thank_you",
      slot: "thank_you_after_details",
      status: "paused",
      variants: armsOf(saved).map((variant) =>
        variant["isHoldout"] === true
          ? { variantKey: variant["variantKey"], weight: variant["weight"], isHoldout: true }
          : { ...variant, blockKey: "ty-offer" },
      ),
    };
    const checked = parseConvertProfile({
      ...sample,
      blocks: [...sample.blocks, offer],
      experiments: [...sample.experiments, thanks],
    });
    if (!checked.ok) throw new Error(checked.errors.join("\n"));
    const from = checked.value as unknown as Json;
    const result = built(thanks, { name: "Renamed" }, from);
    expect(result.blockPatch).toBeUndefined();
    const at = { version: 7, digest: D1, profile: from };
    const draft = stageDomainEdit(
      null,
      "experiments",
      at,
      createDomainEdit("experiments", result.entry, thanks),
    )!;
    // Even a caller that asks for a binding cannot record one outside checkout.
    const asked = stageBlockBinding(draft, at, "ty-offer", "ty-test")!;
    expect(asked.experiments["ty-test"]).not.toHaveProperty("autoBound");
    expect(asked.blocks).toEqual({});
    expect(restored(draft)).toEqual(draft);
    expect(restored(asked)).toEqual(asked);
  });
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessionStorage.clear();
  pathname.mockReset();
  for (const mock of Object.values(router)) mock.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = (node: ReactNode) => act(async () => root.render(node));
const shown = (selector?: string) =>
  ((selector ? container.querySelector(selector) : container)?.textContent ?? "").replace(
    /\s+/g,
    " ",
  );
const findButton = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent === name || b.getAttribute("aria-label") === name,
  );
function button(name: string) {
  const match = findButton(name);
  if (!match) throw new Error("No button " + name);
  return match;
}
const click = (name: string) => act(async () => button(name).click());
function field(label: string) {
  const node = [...container.querySelectorAll("main form label")].find((item) =>
    item.textContent?.startsWith(label),
  );
  const control =
    node?.querySelector<HTMLInputElement | HTMLSelectElement>("input, select") ??
    container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!control) throw new Error("No field " + label);
  return control;
}
function enter(label: string, value: string) {
  const node = field(label);
  const select = node instanceof HTMLSelectElement;
  const proto = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  return act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });
}
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const stored = () => readStoredDraft(SCOPE);
const keep = (draft: WorkspaceDraft) =>
  sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));

const page = (over: Partial<Parameters<typeof OverviewWorkspace>[0]> = {}) => (
  <ConvertShell reportingConfigured workspaceConfigured>
    <OverviewWorkspace
      source="live"
      version={7}
      digest={D1}
      profile={profile}
      applyEnabled
      tenantId={STORE}
      initialNew={false}
      rows={[]}
      {...over}
    />
  </ConvertShell>
);
const asProfile = (value: Json) => value as unknown as typeof profile;

const result = {
  experimentKey: "checkout-pair",
  name: "Checkout pairings",
  surface: "checkout",
  status: "running",
  controlVariantKey: "control_holdout",
  treatmentVariantKey: "treatment",
  controlExposures: 5000,
  controlConversions: 3200,
  treatmentExposures: 5000,
  treatmentConversions: 3390,
  expectedWeights: [50, 50],
  controlRatePct: 64,
  treatmentRatePct: 67.8,
  liftPp: 3.8,
  ciLowPp: 1.9,
  ciHighPp: 5.6,
  pValue: 0.0001,
  srmPValue: 1,
  srmWarning: false,
  bayesianWinProbability: 0.99,
  guardrailsPassed: true,
  guardrailReasons: [],
  significant: true,
  statusLabel: "Significant",
  aovLiftCents: null,
  aovPValue: null,
};
function withReport(change: Partial<LiveOverviewResponse> = {}) {
  const report: LiveOverviewResponse = {
    tenantId: STORE,
    days: 30,
    currencyCode: "USD",
    activeExperimentsCount: 3,
    incrementalRevenueCents: 1000,
    surveyImpressions: 0,
    surveyResponses: 0,
    surveyResponseRate: null,
    configVersion: 7,
    configDigest: D1,
    experiments: [result],
    ...change,
  };
  return { report, rows: reportRows(report) };
}

function fakeApi(current: { version: number; digest: string; profile: Json }) {
  const applied: Json[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/config/baseline"))
        return Response.json({ source: "live", applyEnabled: true, shopDomain: null, ...current });
      const body = JSON.parse(String(init?.body)) as Json;
      if (url.startsWith("/api/config/plan")) {
        const plan = review(body, asProfile(current.profile));
        return plan.valid
          ? Response.json({ ...plan, currentDigest: current.digest })
          : Response.json({ error: "Check the profile." }, { status: 422 });
      }
      applied.push(body);
      return Response.json({
        applied: true,
        noOp: false,
        version: current.version + 1,
        digest: D3,
      });
    }),
  );
  return applied;
}

const PROMOTE = "Promote winner Version B for checkout-pair";
const BLOCKED = "Publish or discard your draft changes before promoting a winner.";

describe("experiments on Overview", () => {
  it("blocks a sample above the experiment limit", async () => {
    await mount(page());
    await click("Plan experiment");
    const lift = document.querySelector<HTMLInputElement>('input[id$="lift"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(lift, "0.1");
      lift.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("10,000,000 visitors per version");
    const action = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "New experiment with this",
    );
    expect(action?.disabled).toBe(true);
    expect(document.querySelector('a[href*="visitors="]')).toBeNull();
  });

  it.each(["preview", "configUnavailable"] as const)("omits the handoff in %s", async (mode) => {
    await mount(
      <ConvertShell reportingConfigured workspaceConfigured>
        <OverviewReport shopDomain={undefined} rows={[]} activeCount={0} {...{ [mode]: true }} />
      </ConvertShell>,
    );
    await click("Plan experiment");
    expect(document.body.textContent).toContain("Sample size calculator");
    expect(document.body.textContent).not.toContain("New experiment with this");
  });
  it.each(["-5", "2.5", "10000001"])("ignores invalid planned visitors %s", async (visitors) => {
    await mount(
      <ConvertShell reportingConfigured workspaceConfigured>
        {await Experiments({ searchParams: Promise.resolve({ new: "1", visitors }) })}
      </ConvertShell>,
    );
    expect(field("Minimum visitors per version").value).toBe("");
  });

  it("carries the planned sample into a new experiment without saving or changing win probability", async () => {
    await mount(page());
    await click("Plan experiment");
    const link = [...document.querySelectorAll("a")].find(
      (a) => a.textContent === "New experiment with this",
    );
    expect(link).toBeDefined();
    const url = new URL(link!.href, "http://localhost");
    expect(url.pathname).toBe("/experiments");
    await mount(
      <ConvertShell reportingConfigured workspaceConfigured>
        {await Experiments({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) })}
      </ConvertShell>,
    );
    expect(field("Minimum visitors per version").value).toBe("17943");
    expect(field("Chance to beat comparison").value).toBe("");
    expect(stored()).toBeNull();
  });

  it("shows one readiness state and puts the promotion button in the title actions", async () => {
    await mount(page(withReport()));
    expect(shown('tbody td[data-phone="state"]')).toBe("Ready to promote");
    expect(button(PROMOTE).closest("table")).toBeNull();
    expect(button(PROMOTE).closest(".aui-frame__actions, .page-header")).not.toBeNull();
  });

  it("blocks the affected row after a stale promotion refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error: "stale" }, { status: 409 })),
    );
    await mount(page(withReport()));
    await click(PROMOTE);
    const confirm = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Confirm promote",
    )!;
    await act(async () => confirm.click());
    expect(shown('tbody td[data-phone="state"]')).toBe("Promotion blocked");
    expect(shown("main")).toContain("Reload results");
    router.refresh.mockClear();
    await click("Reload results");
    expect(router.refresh).toHaveBeenCalled();
  });

  it("pauses and resumes as a draft, and holds back promotion meanwhile", async () => {
    await mount(page(withReport()));
    button(PROMOTE);
    await click("Pause checkout-pair");
    expect(stored()!.experiments["checkout-pair"]!.changedFields).toEqual({ status: "paused" });
    expect(shown("tbody")).toContain("Paused");
    expect(shown("tbody")).toContain("Draft changes");
    expect(shown("tbody")).toContain(BLOCKED);
    expect(findButton(PROMOTE)).toBeUndefined();
    await click("Resume checkout-pair");
    expect(stored()).toBeNull();
    button(PROMOTE);
  });

  it("holds back promotion while only the block of an experiment is drafted", async () => {
    const block = findBlock(store, "pair")!;
    const { experimentKey: _owner, ...unbound } = block;
    keep(stageDomainEdit(null, "blocks", base, createDomainEdit("blocks", unbound, block))!);
    await mount(page(withReport()));
    expect(shown("tbody")).toContain(BLOCKED);
  });

  it.each([
    ["turned off", { enabled: false }],
    ["given a new heading", { heading: "Mine" }],
  ])("holds back promotion while a bound block is %s on Blocks", async (_name, change) => {
    keep(blockEdit("pair", change));
    await mount(page(withReport()));
    expect(shown("tbody")).toContain(BLOCKED);
    expect(findButton(PROMOTE)).toBeUndefined();
  });

  it("still promotes while an unrelated block is drafted", async () => {
    keep(blockEdit("care", { title: "Mine" }));
    await mount(page(withReport()));
    button(PROMOTE);
  });

  it("identifies blocked promotions even when the draft changes the name", async () => {
    keep(stage({ ...saved, name: "Renamed" }, saved));
    await mount(page(withReport()));
    expect(shown('tbody td[data-phone="state"]')).toBe("Promotion blocked");
  });

  it("keeps the published name on the numbers while a new one is drafted", async () => {
    keep(stage({ ...saved, name: "Renamed" }, saved));
    const srmWarning = { ...result, srmWarning: true };
    await mount(page(withReport({ experiments: [srmWarning] })));
    const scopes = [...container.querySelectorAll(".kpi-scope")].map((node) => node.textContent);
    expect(scopes).toEqual(["Checkout pairings · Version B", "Checkout pairings · Version B"]);
    expect(shown("tbody")).toContain("Renamed");
    expect(shown("tbody")).toContain("Draft changes");
    expect(shown("main")).toContain("Traffic split looks uneven in Checkout pairings");
    expect(
      [...container.querySelectorAll("a")]
        .find((link) => link.textContent === "View split")
        ?.getAttribute("href"),
    ).toBe("/experiments/checkout-pair");
  });

  it("keeps an unbinding made on Blocks when the experiment draft is removed", async () => {
    keep(blockEdit("pair", { heading: "Mine", experimentKey: undefined }));
    await mount(page({ initialNew: true }));
    await enter("Experiment ID", "fresh");
    await enter("Offer block for version B", "pair");
    await click("Save draft");
    expect(stored()!.blocks["pair"]!.entry).toMatchObject({ experimentKey: "fresh" });
    await mount(page());
    await click("Remove draft of fresh");
    const { changedFields, removedFields } = stored()!.blocks["pair"]!;
    expect(changedFields).toEqual({ heading: "Mine" });
    expect(removedFields).toEqual(["experimentKey"]);
  });

  it("keeps a holdout drafted by hand when its experiment is removed, and reports it", async () => {
    const holdout = { ...findBlock(store, "baseline")!, key: "my-holdout", experimentKey: "fresh" };
    keep(stageDomainEdit(boundDraft(), "blocks", base, createDomainEdit("blocks", holdout, null))!);
    fakeApi(base);
    await mount(page());
    await click("Remove draft of fresh");
    expect(Object.keys(stored()!.blocks)).toEqual(["my-holdout"]);
    await click("Review changes");
    expect(shown("dialog")).toContain("Experiment fresh is no longer available.");
    expect(shown('dialog a[href="/blocks?edit=my-holdout"]')).toBe("Edit my-holdout");
    expect(findButton("Keep my edit")).toBeUndefined();
    button("Drop this change");
  });

  it("promotes only from the 30-day window", async () => {
    for (const days of [7, 14, 90]) {
      await mount(page(withReport({ days })));
      expect(findButton(PROMOTE)).toBeUndefined();
      expect(shown("tbody")).toContain("Promotion checks use the 30-day window.");
    }
  });

  it("shows the published paused state once alongside its Resume action", async () => {
    const paused = withEntry(store, "experiments", { ...saved, status: "paused" });
    await mount(
      page({
        profile: asProfile(paused),
        ...withReport({ experiments: [{ ...result, status: "paused", guardrailsPassed: false }] }),
      }),
    );
    button("Resume checkout-pair");
    expect(shown("tbody").match(/Paused/g)).toHaveLength(1);
  });

  it("offers Resume only with a block to run on", async () => {
    const paused = withEntry(store, "experiments", { ...saved, status: "paused" });
    await mount(page({ profile: asProfile(paused) }));
    button("Resume checkout-pair");
    await act(async () => root.unmount());
    root = createRoot(container);
    const blocks = objects(paused["blocks"]).map((block) =>
      block["key"] === "pair" ? { ...block, enabled: false } : block,
    );
    await mount(page({ profile: asProfile({ ...paused, blocks }) }));
    expect(findButton("Resume checkout-pair")).toBeUndefined();
    button("Duplicate checkout-pair");
  });

  it("keeps a concluded experiment closed, even with an older draft", async () => {
    keep(stage({ ...saved, status: "paused" }, saved));
    const done = asProfile(withEntry(store, "experiments", concluded));
    await mount(page({ ...withReport(), profile: done }));
    expect(shown("tbody")).toContain("Finished");
    expect(container.querySelector('[aria-label="Edit checkout-pair"]')).toBeNull();
    for (const name of ["Pause checkout-pair", "Resume checkout-pair", PROMOTE])
      expect(findButton(name)).toBeUndefined();
    button("Remove draft of checkout-pair");
  });

  it("lists drafts without results on their own, and removes them with their block", async () => {
    keep(boundDraft());
    await mount(page(withReport()));
    expect(shown("table")).toContain("New experiment");
    expect(shown("table")).toContain("Draft changes");
    expect(shown("main")).toContain("Checkout, after items");
    expect(shown("main")).toContain("Traffic split: 50% / 50%");
    await click("Remove draft of fresh");
    expect(stored()).toBeNull();
    expect(container.querySelector('[aria-label="Edit fresh"]')).toBeNull();
  });

  it("duplicates a stale draft as it was drafted and lists it without reopening it", async () => {
    keep(stage({ ...saved, name: "Mine" }, saved));
    const newer = withEntry(store, "experiments", { ...saved, status: "paused" });
    await mount(page({ version: 8, digest: D2, profile: asProfile(newer) }));
    await click("Duplicate checkout-pair");
    expect(stored()!.experiments["checkout-pair-copy"]!.entry).toEqual(
      duplicateExperiment({ ...saved, name: "Mine" }, []),
    );
    expect(router.push).toHaveBeenCalledWith("/experiments/checkout-pair-copy");
    await mount(page({ initialEditKey: "checkout-pair-copy" }));
    await mount(page());
    expect(router.push).toHaveBeenCalledOnce();
    expect(shown("main")).toContain("Mine (copy)");
  });
});

describe("experiment editor", () => {
  it("edits the split and checks, previews, stages and publishes", async () => {
    pathname.mockReturnValue("/experiments/checkout-pair");
    const applied = fakeApi(base);
    await mount(page({ initialEditKey: "checkout-pair" }));
    expect(shown("h1")).toBe("Checkout pairings");
    expect(button("Save draft").disabled).toBe(true);
    expect(button("Discard").disabled).toBe(true);
    expect([...(field("Status") as HTMLSelectElement).options].map(({ value }) => value)).toEqual([
      "draft",
      "running",
      "paused",
      "archived",
    ]);
    expect(shown(".promo-preview")).toContain("Uses store defaults");
    expect(shown("form")).toContain("Promotion checks");
    expect(shown("form")).toContain("Leave blank to use the built-in checks.");
    await enter("Version B traffic slider", "70");
    expect(shown(".save-bar")).toContain("Changes are not saved to your draft yet.");
    expect(shown(".save-bar")).not.toContain("1 change not published yet");
    expect(field("Version B traffic (%)").value).toBe("70");
    await enter("Version B traffic (%)", "65");
    expect(field("Version B traffic slider").value).toBe("65");
    expect(shown(".split-legend")).toBe("Comparison group: 35%Version B: 65%");
    expect(shown(".traffic-fields")).toContain(
      "Comparison group, no offer35%Version B, Complete the set65%",
    );
    expect(shown(".promo-preview")).toContain("Traffic split35 / 65");
    expect(shown("form")).toMatch(/Comparison group, no offer35%Version B, Complete the set.*65%/);
    await enter("Minimum visitors per version", "1000");
    await enter("Chance to beat comparison (%)", "95.5");
    expect(field("Chance to beat comparison (%)").value).toBe("95.5");
    await click("Save draft");
    expect(shown(".save-bar")).toContain("1 change not published yet");
    expect(shown(".save-bar")).not.toContain("example.myshopify.com");
    expect(button("Review changes").closest(".save-bar")).toBeNull();
    await click("Review changes");
    expect(shown("dialog")).toContain("minimum visitors per arm");
    expect(shown("dialog")).toContain("95.5%");
    expect(shown("dialog")).not.toMatch(/guardrails|surface/i);
    await click("Publish 1 change");
    expect(findExperiment(applied[0]!["profile"] as Json, "checkout-pair")).toEqual({
      ...saved,
      variants: [
        { ...armsOf(saved)[0], weight: 35 },
        { ...armsOf(saved)[1], weight: 65 },
      ],
      guardrails: { minExposuresPerArm: 1000, minWinProbability: 0.955 },
    });
  });

  it("creates a running experiment and its block binding in one step", async () => {
    await mount(page({ initialNew: true }));
    expect(shown("form")).toContain("until you set it to Running.");
    await enter("Experiment ID", "checkout-pair");
    expect(shown('[role="alert"]')).toContain("This ID is already in use.");
    expect(container.querySelector("details.technical input[aria-invalid=true]")).not.toBeNull();
    await enter("Experiment ID", "fresh");
    await enter("Status", "running");
    expect(shown('[role="alert"]')).toContain("must bind an enabled checkout upsell block");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Offer block for version B", "spare");
    expect(shown(".promo-preview")).toContain("BlockComplete the set");
    await click("Save draft");
    expect(router.replace).toHaveBeenCalledWith("/experiments/fresh");
    expect(stored()!.experiments["fresh"]!.mode).toBe("create");
    expect(stored()!.blocks["spare"]!.changedFields).toEqual({ experimentKey: "fresh" });
  });

  it("gives a drafted block back when another one is chosen, or the experiment moves", async () => {
    keep(boundDraft());
    await mount(page({ initialEditKey: "fresh" }));
    await enter("Status", "draft");
    await enter("Location", "cart");
    expect(container.querySelector('form [aria-label="Placement"]')).not.toBeNull();
    expect(container.querySelector('form [aria-label="Placement"]')?.textContent).toContain(
      "Before total",
    );
    expect(shown("form")).not.toContain("Offer block for version B");
    await click("Save draft");
    expect(stored()!.blocks).toEqual({});
    expect(armsOf(stored()!.experiments["fresh"]!.entry)[1]).not.toHaveProperty("blockKey");
  });

  it("gives a block back when another one is chosen, and records the new one", async () => {
    keep(boundDraft());
    const second = { ...findBlock(store, "spare")!, key: "second" };
    const from = asProfile(withEntry(store, "blocks", second));
    await mount(page({ profile: from, initialEditKey: "fresh" }));
    await enter("Offer block for version B", "second");
    await click("Save draft");
    expect(Object.keys(stored()!.blocks)).toEqual(["second"]);
    expect(stored()!.experiments["fresh"]!.autoBound).toEqual({
      blockKey: "second",
      previousExperimentKey: null,
    });
  });

  it("does not save a move while blocks at the old location belong to it", async () => {
    await mount(page({ initialEditKey: "checkout-pair" }));
    await enter("Location", "cart");
    expect(shown('[role="alert"]')).toContain(
      "Block pair, baseline still belongs to this experiment at Checkout (after_items).",
    );
    expect(button("Save draft").disabled).toBe(true);
  });

  it("keeps a slot someone chose when the location changes", async () => {
    await mount(page({ initialNew: true }));
    const placement = container.querySelector<HTMLElement>('form [aria-label="Placement"]')!;
    await act(async () => placement.click());
    const customPlacement = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (o) => o.textContent === "Custom placement",
    )!;
    await act(async () => customPlacement.click());
    await enter("Placement slot", "my_slot");
    await enter("Location", "thank_you");
    expect(field("Placement slot").value).toBe("my_slot");
  });

  it("leaves custom variants to Source JSON", async () => {
    const from = withEntry(store, "experiments", custom);
    await mount(page({ profile: asProfile(from), initialEditKey: "three-way" }));
    expect(shown("form")).toContain("Change these weights in For developers.");
    expect(shown("form")).not.toContain("Version B traffic");
    expect(shown(".split-legend")).toBe("Comparison group34%Version B33%Version C33%");
  });

  it("previews the landing page assigned to a custom experiment without a block", async () => {
    const studio = findExperiment(store, "studio-edit")!;
    const profile = withEntry(store, "experiments", {
      ...studio,
      variants: [
        { variantKey: "control_holdout", weight: 50, isHoldout: true },
        { variantKey: "treatment", weight: 25 },
        { variantKey: "third", weight: 25 },
      ],
    });
    await mount(page({ profile: asProfile(profile), initialEditKey: "studio-edit" }));
    expect(shown(".experiment-preview")).toContain("The studio collection");
    expect(shown(".experiment-preview")).toContain("Version B");
    expect(shown(".experiment-preview .edit-card")).not.toContain("Store theme fonts");
  });

  it("shows a concluded experiment read-only, with a way to start over", async () => {
    const done = withEntry(store, "experiments", concluded);
    await mount(page({ profile: asProfile(done), initialEditKey: "checkout-pair" }));
    expect(container.querySelector("main form")).toBeNull();
    expect(button("Duplicate checkout-pair").closest(".aui-frame__heading")).not.toBeNull();
    for (const action of ["Discard", "Save draft", "Review changes"])
      expect(button(action).disabled).toBe(true);
    expect(shown("main")).toContain("This experiment finished. Duplicate it to make changes.");
    await click("Duplicate checkout-pair");
    expect(router.push).toHaveBeenCalledWith("/experiments/checkout-pair-copy");
    expect(stored()!.experiments["checkout-pair-copy"]!.entry["status"]).toBe("draft");
  });

  it("points back to Overview from an experiment that does not exist", async () => {
    await mount(page({ initialEditKey: "gone" }));
    expect(shown("main")).toContain("This experiment is unavailable");
    expect(shown("main")).toContain("Back to experiments");
  });

  it("links to the planner from preview", async () => {
    await mount(<ExperimentPreview entry={saved} profile={store} />);
    expect(shown()).toContain("WhereCheckout");
    expect(shown()).toContain("Traffic split50 / 50");
    expect(shown()).toContain("BlockComplete the set");
    expect(shown()).toContain("Plan experiment");
  });
});

const conflictValues = (name: string) =>
  [...container.querySelectorAll(`dialog [aria-label="${name} of checkout-pair"] dd`)].map(
    (node) => node.textContent,
  );

describe("review dialog", () => {
  it("offers only Edit and Drop for a block edit that breaks a running experiment", async () => {
    keep(blockEdit("pair", { enabled: false }));
    fakeApi(base);
    await mount(page());
    await click("Review changes");
    expect(shown("dialog")).toContain(
      "Running experiment checkout-pair needs block pair, but it is turned off.",
    );
    expect(shown('dialog a[href="/blocks?edit=pair"]')).toBe("Edit pair");
    expect(findButton("Keep my edit")).toBeUndefined();
    await click("Drop this change");
    expect(stored()).toBeNull();
  });

  it("shows conflicting settings in plain words", async () => {
    const { entry } = built(saved, {
      name: "Mine",
      treatmentWeight: "70",
      minExposuresPerArm: "1000",
      minConversionsPerArm: "50",
      minWinProbabilityPct: "95",
      status: "paused",
    });
    keep(stage(entry, saved));
    const other = built(saved, { treatmentWeight: "20", minExposuresPerArm: "5" }).entry;
    fakeApi(live(withEntry(store, "experiments", { ...other, status: "archived" })));
    await mount(page());
    await click("Review changes");
    expect(shown('dialog [aria-label="Status of checkout-pair"]')).toContain(
      "Checkout pairings · Your draft: Mine",
    );
    expect(conflictValues("Status")).toEqual(["Archived", "Paused"]);
    expect(conflictValues("Traffic split")).toEqual([
      "Comparison group 80% (holdout, block: baseline), Version B 20% (block: pair)",
      "Comparison group 30% (holdout, block: baseline), Version B 70% (block: pair)",
    ]);
    expect(conflictValues("Promotion checks")).toEqual([
      "Min visitors per arm: 5",
      "Min visitors per arm: 1,000, Min orders per arm: 50, Min chance to beat control: 95%",
    ]);
  });

  it("only lets go of an edit whose experiment has concluded", async () => {
    keep(stage({ ...saved, name: "Mine" }, saved));
    fakeApi(live(withEntry(store, "experiments", concluded)));
    await mount(page());
    await click("Review changes");
    expect(shown("dialog")).toContain("Whole experiment");
    expect(shown("dialog")).toContain(CONCLUDED_MESSAGE);
    expect(findButton("Keep my edit")).toBeUndefined();
    expect(container.querySelector('dialog a[href="/experiments/checkout-pair"]')).toBeNull();
    await click("Drop this change");
    expect(shown("dialog")).not.toContain(CONCLUDED_MESSAGE);
  });

  it("links to the editor for a draft that no longer fits the store", async () => {
    keep(stage(built(saved, { treatmentWeight: "70" }).entry, saved));
    fakeApi(live(without(store, "blocks", "pair")));
    await mount(page());
    await click("Review changes");
    expect(shown("dialog")).toContain("Block pair is no longer available");
    expect(container.querySelector('dialog a[href="/experiments/checkout-pair"]')).not.toBeNull();
  });
});

const open = async (draft: WorkspaceDraft, view: "source" | "review" = "source") => {
  fakeApi(base);
  keep(draft);
  await mount(
    <ConvertShell reportingConfigured workspaceConfigured>
      <Editor
        initialProfile={JSON.stringify(profile, null, 2)}
        baselinePlan={review(profile, profile)}
        currentVersion={7}
        currentDigest={D1}
        applyEnabled
        workspace={{ ...base, source: "live", applyEnabled: true, tenantId: STORE }}
        initialView={view}
        pageReview={view === "review"}
      />
    </ConvertShell>,
  );
};
const source = () => container.querySelector<HTMLTextAreaElement>("#profile")!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      source(),
      value,
    );
    source().dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("configuration handoff for all six parts", () => {
  it("names one change and warns about the open settings file before discard", async () => {
    await open(draftOf("blocks"), "review");
    await click("Discard all");
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Discard 1 change?");
    expect(dialog?.textContent).toContain("Version 7 stays live.");
    expect(dialog?.textContent).toContain("An open settings file can still contain these edits.");
    expect(stored()).not.toBeNull();
  });

  it("loads and discards every part together", async () => {
    const all = draftOf(...ALL);
    await open(all);
    expect(shown(".staged-banner")).toContain("You have 6 draft changes from");
    expect(shown(".staged-banner")).toContain("Offer rules and Experiments.");
    const before = source().value;
    await click("Load draft changes");
    await settle();
    expect(JSON.parse(source().value)).toEqual(
      JSON.parse(JSON.stringify(applyStagedDraft(store, all))),
    );
    await click("Discard all");
    expect(JSON.parse(source().value)).toEqual(JSON.parse(before));
    expect(sessionStorage).toHaveLength(0);
  });

  it("keeps Apply off when a loaded experiment got another key before Discard", async () => {
    await open(draftOf("experiments"));
    await click("Load draft changes");
    await settle();
    const text = source().value;
    await type(text.replace('"key": "checkout-pair"', '"key": "renamed"'));
    await click("Discard all");
    expect(shown()).toContain("Source JSON no longer has experiment checkout-pair.");
    expect(button("Publish").disabled).toBe(true);
    await type(text);
    await click("Discard all");
    expect(findExperiment(JSON.parse(source().value) as Json, "checkout-pair")!["name"]).toBe(
      saved["name"],
    );
  });
});

it("confirms a coupled draft save without promising a one-click reversal", async () => {
  keep(blockEdit("pair", { heading: "Mine", experimentKey: undefined }));
  await mount(page({ initialNew: true }));
  await enter("Experiment ID", "fresh");
  await enter("Offer block for version B", "pair");
  await click("Save draft");
  expect(stored()!.blocks["pair"]!.entry).toMatchObject({ experimentKey: "fresh" });
  const undo = [...document.querySelectorAll("button")].find((b) => b.textContent === "Undo");
  expect(undo).toBeUndefined();
  expect(document.body.textContent).toContain("Saved to your draft");
});

it("only shows the storage warning when an experiment stays in memory", async () => {
  keep(blockEdit("pair", { heading: "Mine", experimentKey: undefined }));
  await mount(page({ initialNew: true }));
  await enter("Experiment ID", "fresh");
  await enter("Offer block for version B", "pair");
  vi.stubGlobal("sessionStorage", {
    setItem() {
      throw new Error("blocked");
    },
  });
  await click("Save draft");
  expect(document.body.textContent).toContain("This browser could not save the draft");
  expect(document.body.textContent).not.toContain("Saved to your draft");
});

it("keeps expanded results together and explains a missing comparison", async () => {
  pathname.mockReturnValue("/experiments");
  await mount(
    page(
      withReport({
        experiments: [
          result,
          {
            ...result,
            experimentKey: "gift",
            name: "Gift",
            controlExposures: 0,
            controlConversions: 0,
            guardrailsPassed: false,
            srmWarning: true,
          },
        ],
      }),
    ),
  );
  const openers = container.querySelectorAll<HTMLButtonElement>(".aui-table__expand button");
  for (const opener of openers) await act(async () => opener.click());
  expect(container.querySelectorAll(".experiment-versions")).toHaveLength(2);
  expect(shown("tbody")).toContain("View checks");
  expect(shown("tbody")).toContain("Comparison unavailable");
  expect(shown("tbody")).toContain("The comparison result is missing.");
});
