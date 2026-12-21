// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentSchema, parseConvertProfile } from "@archwayai/convert-config/schema";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => router }));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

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
  unstageExperimentEdit,
  withoutPublished,
  type DraftDomain,
  type WorkspaceDraft,
} from "../src/app/draft-store";
import { ExperimentPreview } from "../src/app/experiments/experiment-preview";
import { OverviewWorkspace } from "../src/app/experiments/overview-workspace";
import { reportRows } from "../src/app/overview-report";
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
    const { entry, blockPatch } = built(saved, { surface: "cart", slot: "before_total" });
    expect(armsOf(entry).every((arm) => !("blockKey" in arm))).toBe(true);
    expect(blockPatch).toBeUndefined();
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
    expect(unstageExperimentEdit(draft, "fresh")).toBeNull();

    // Other changes to the block stay.
    const block = findBlock(store, "spare")!;
    const edited = stageDomainEdit(
      draft,
      "blocks",
      base,
      createDomainEdit("blocks", { ...block, heading: "Mine", experimentKey: "fresh" }, block),
    );
    const left = unstageExperimentEdit(edited, "fresh")!;
    expect(left.experiments).toEqual({});
    expect(left.blocks["spare"]!.entry).toEqual({ ...block, heading: "Mine" });
  });

  it("releases a block that only the draft had bound to a published experiment", () => {
    const { entry } = built(saved, { blockKey: "spare" });
    const draft = stageBlockBinding(stage(entry, saved), base, "spare", "checkout-pair");
    expect(hasExperimentChanges(draft, "checkout-pair")).toBe(true);
    expect(unstageExperimentEdit(draft, "checkout-pair")).toBeNull();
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
    const detached = without(store, "landingPages", "studio");
    const { entry } = built(studio, { surface: "cart", slot: "before_total" }, detached);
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

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessionStorage.clear();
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

const PROMOTE = "Promote winner treatment for checkout-pair";
const BLOCKED = "Publish or discard your draft changes before promoting a winner.";

describe("experiments on Overview", () => {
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

  it("promotes only from the 30-day window", async () => {
    for (const days of [7, 14, 90]) {
      await mount(page(withReport({ days })));
      expect(findButton(PROMOTE)).toBeUndefined();
      expect(shown("tbody")).toContain("Promotion checks use the 30-day window.");
    }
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
    expect(shown("tbody")).toContain("Concluded");
    expect(container.querySelector('[aria-label="Edit checkout-pair"]')).toBeNull();
    for (const name of ["Pause checkout-pair", "Resume checkout-pair", PROMOTE])
      expect(findButton(name)).toBeUndefined();
    button("Remove draft of checkout-pair");
  });

  it("lists drafts without results on their own, and removes them with their block", async () => {
    keep(boundDraft());
    await mount(page(withReport()));
    expect(shown("table")).not.toContain("New experiment");
    expect(shown("main")).toContain("Draft and other experiments");
    expect(shown("main")).toContain("New experimentRunningDraft changesCheckout, after items");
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
    expect(router.push).toHaveBeenCalledWith("/?edit=checkout-pair-copy");
    await mount(page({ initialEditKey: "checkout-pair-copy" }));
    await mount(page());
    expect(router.push).toHaveBeenCalledOnce();
    expect(shown("main")).toContain("Mine (copy)");
  });
});

describe("experiment editor", () => {
  it("edits the split and checks, previews, stages and publishes", async () => {
    const applied = fakeApi(base);
    await mount(page({ initialEditKey: "checkout-pair" }));
    expect(shown("h1")).toBe("Edit experiment");
    expect(button("Save draft").disabled).toBe(true);
    expect([...(field("Status") as HTMLSelectElement).options].map(({ value }) => value)).toEqual([
      "draft",
      "running",
      "paused",
      "archived",
    ]);
    expect(shown(".promo-preview")).toContain("Uses store defaults");
    await enter("Variant traffic slider", "70");
    expect(field("Variant traffic (%)").value).toBe("70");
    await enter("Variant traffic (%)", "65");
    expect(field("Variant traffic slider").value).toBe("65");
    expect(shown(".split-legend")).toBe("Control holdout: 35%Variant: 65%");
    expect(shown("form")).toContain("Control holdout: 35%, Variant: 65%");
    await enter("Minimum visitors per arm", "1000");
    await enter("Minimum chance to beat control (%)", "95.5");
    expect(shown(".promo-preview")).toContain("At least 95.5% chance to beat control");
    await click("Save draft");
    await click("Review and publish");
    expect(shown("dialog")).toContain("minimum visitors per arm");
    expect(shown("dialog")).toContain("95.5%");
    expect(shown("dialog")).not.toMatch(/guardrails|surface/i);
    await click("Apply 1 change");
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
    expect(shown(".promo-preview")).toContain("until you set its status to Running.");
    await enter("Experiment key", "checkout-pair");
    expect(shown('[role="alert"]')).toContain("Key checkout-pair already exists.");
    await enter("Experiment key", "fresh");
    await enter("Status", "running");
    expect(shown('[role="alert"]')).toContain("must bind an enabled checkout upsell block");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Checkout upsell block", "spare");
    expect(shown(".promo-preview")).toContain("spare");
    await click("Save draft");
    expect(router.replace).toHaveBeenCalledWith("/?edit=fresh");
    expect(stored()!.experiments["fresh"]!.mode).toBe("create");
    expect(stored()!.blocks["spare"]!.changedFields).toEqual({ experimentKey: "fresh" });
  });

  it("gives a drafted block back when another one is chosen, or the experiment moves", async () => {
    keep(boundDraft());
    await mount(page({ initialEditKey: "fresh" }));
    await enter("Status", "draft");
    await enter("Location", "cart");
    expect(field("Placement slot").value).toBe("before_total");
    expect(shown("form")).not.toContain("Checkout upsell block");
    await click("Save draft");
    expect(stored()!.blocks).toEqual({});
    expect(armsOf(stored()!.experiments["fresh"]!.entry)[1]).not.toHaveProperty("blockKey");
  });

  it("keeps a slot someone chose when the location changes", async () => {
    await mount(page({ initialNew: true }));
    await enter("Placement slot", "my_slot");
    await enter("Location", "thank_you");
    expect(field("Placement slot").value).toBe("my_slot");
  });

  it("leaves custom variants to Source JSON", async () => {
    const from = withEntry(store, "experiments", custom);
    await mount(page({ profile: asProfile(from), initialEditKey: "three-way" }));
    expect(shown("form")).toContain(
      "This experiment has custom variants. Edit variants and weights in Source JSON.",
    );
    expect(shown("form")).not.toContain("Variant traffic");
    expect(shown(".split-legend")).toBe("control: 34%a: 33%b: 33%");
  });

  it("shows a concluded experiment read-only, with a way to start over", async () => {
    const done = withEntry(store, "experiments", concluded);
    await mount(page({ profile: asProfile(done), initialEditKey: "checkout-pair" }));
    expect(container.querySelector("main form")).toBeNull();
    expect(shown("main")).toContain(
      "This experiment has concluded. Duplicate it from Overview to start a new test.",
    );
    await click("Duplicate checkout-pair");
    expect(router.push).toHaveBeenCalledWith("/?edit=checkout-pair-copy");
    expect(stored()!.experiments["checkout-pair-copy"]!.entry["status"]).toBe("draft");
  });

  it("points back to Overview from an experiment that does not exist", async () => {
    await mount(page({ initialEditKey: "gone" }));
    expect(shown("main")).toContain("No experiment uses the key gone.");
    expect(shown("main")).toContain("Back to Overview");
  });

  it("previews next to the sample size calculator", async () => {
    await mount(<ExperimentPreview entry={saved} profile={store} />);
    expect(shown()).toContain("Experiment summaryRunning");
    expect(shown()).not.toContain("Shoppers will not be assigned");
    expect(shown()).toContain("Checkout, after items");
    expect(shown()).toContain("Complete the set pair");
    expect(shown()).toContain("Sample size calculator");
    const parts = [...container.querySelectorAll<HTMLElement>(".split-bar > span")];
    expect(parts.map((part) => part.className)).toEqual(["split-holdout", "split-treatment"]);
    expect(parts.map((part) => part.style.flexGrow)).toEqual(["50", "50"]);
  });
});

const conflictValues = (name: string) =>
  [...container.querySelectorAll(`dialog [aria-label="${name} of checkout-pair"] dd`)].map(
    (node) => node.textContent,
  );

describe("review dialog", () => {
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
    await click("Review and publish");
    expect(conflictValues("Status")).toEqual(["Archived", "Paused"]);
    expect(conflictValues("Traffic split")).toEqual([
      "control_holdout 80% (holdout, block: baseline), treatment 20% (block: pair)",
      "control_holdout 30% (holdout, block: baseline), treatment 70% (block: pair)",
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
    await click("Review and publish");
    expect(shown("dialog")).toContain("Whole experiment");
    expect(shown("dialog")).toContain(CONCLUDED_MESSAGE);
    expect(findButton("Keep my edit")).toBeUndefined();
    expect(container.querySelector('dialog a[href="/?edit=checkout-pair"]')).toBeNull();
    await click("Drop this change");
    expect(shown("dialog")).not.toContain(CONCLUDED_MESSAGE);
  });

  it("links to the editor for a draft that no longer fits the store", async () => {
    keep(stage(built(saved, { treatmentWeight: "70" }).entry, saved));
    fakeApi(live(without(store, "blocks", "pair")));
    await mount(page());
    await click("Review and publish");
    expect(shown("dialog")).toContain("Block pair is no longer available");
    expect(container.querySelector('dialog a[href="/?edit=checkout-pair"]')).not.toBeNull();
  });
});

const open = async (draft: WorkspaceDraft) => {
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
        initialView="source"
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
  it("loads and discards every part together", async () => {
    const all = draftOf(...ALL);
    await open(all);
    expect(shown(".staged-banner")).toContain("You have 6 draft changes from");
    expect(shown(".staged-banner")).toContain("Rulesets and Overview.");
    const before = source().value;
    await click("Load draft changes");
    await settle();
    expect(JSON.parse(source().value)).toEqual(
      JSON.parse(JSON.stringify(applyStagedDraft(store, all))),
    );
    await click("Discard");
    expect(JSON.parse(source().value)).toEqual(JSON.parse(before));
    expect(sessionStorage).toHaveLength(0);
  });

  it("keeps Apply off when a loaded experiment got another key before Discard", async () => {
    await open(draftOf("experiments"));
    await click("Load draft changes");
    await settle();
    const text = source().value;
    await type(text.replace('"key": "checkout-pair"', '"key": "renamed"'));
    await click("Discard");
    expect(shown()).toContain("Source JSON no longer has experiment checkout-pair.");
    expect(button("Apply").disabled).toBe(true);
    await type(text);
    await click("Discard");
    expect(findExperiment(JSON.parse(source().value) as Json, "checkout-pair")!["name"]).toBe(
      saved["name"],
    );
  });
});
