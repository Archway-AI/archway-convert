// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConvertProfile, SurveySchema } from "@archwayai/convert-config/schema";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/surveys", useRouter: () => router }));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import Editor from "../src/app/config/editor";
import type { Json } from "../src/app/config/promo-builder";
import {
  buildSurveyEntry,
  duplicateSurvey,
  surveyAdvancedSettings,
  surveyDefaults,
  surveyFormFromEntry,
  type SurveyForm,
} from "../src/app/config/survey-builder";
import {
  allStagedEdits,
  applyStagedDraft,
  conflictId,
  createEdit,
  draftStorageKey,
  findPromo,
  findSurvey,
  parseDraft,
  readStoredDraft,
  reconcileDraftWithBaseline,
  revertStagedDraft,
  stageDomainEdit,
  stagedDomainEdits,
  unstageDomainEdit,
  withoutPublished,
  type DraftDomain,
  type WorkspaceDraft,
} from "../src/app/draft-store";
import { ConvertShell } from "../src/app/shell";
import { SurveyPreview } from "../src/app/surveys/survey-preview";
import { SurveysWorkspace } from "../src/app/surveys/surveys-workspace";
import { review } from "../src/plan";
import { sample } from "../src/sample";

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);
const D3 = "3".repeat(64);
const STORE = "2addbd77-1599-4bd3-953b-24a2e136b818";
const SCOPE = `live:${STORE}`;

const survey: Json = {
  key: "post-delivery",
  enabled: true,
  slot: "order_status_after_details",
  prompt: "How did you hear about us?",
  questionType: "multi_response",
  maxSelections: 2,
  options: [
    { key: "search", label: "Search" },
    { key: "social", label: "Social media" },
    { key: "friend", label: "Friend or family" },
  ],
  followUpQuestions: [{ parentOptionKey: "social", prompt: "Which app?", allowFreeText: true }],
  randomizeOptions: true,
  allowOther: true,
  otherLabel: "Somewhere else",
  skipReturningCustomers: true,
  excludeOrderTags: ["wholesale"],
  targetCountries: ["US"],
  targetProductIds: ["teapot"],
  metafieldNamespace: "custom",
  metafieldKey: "source",
  incentive: { couponCode: "THANKS10", label: "10% off", autoApply: true },
};
/** Shares its key with the survey above, which is legal. */
const promo: Json = {
  kind: "promo_bar",
  key: "post-delivery",
  enabled: true,
  messages: ["Free shipping"],
};

const parsed = parseConvertProfile({
  ...sample,
  blocks: sample.blocks.filter((block) => block.blockType !== "survey_card"),
  promoPlacements: [promo],
  surveys: [survey],
});
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
const profile = parsed.value;
const saved = findSurvey(profile as Json, "post-delivery")!;
const savedPromo = findPromo(profile as Json, "post-delivery")!;
const base = { version: 7, digest: D1, profile: profile as Json };
const moved = (change: Json, promoChange: Json = {}) => ({
  version: 8,
  digest: D2,
  profile: {
    ...base.profile,
    promoPlacements: [{ ...savedPromo, ...promoChange }],
    surveys: [{ ...saved, ...change }],
  } as Json,
});

const form = surveyFormFromEntry(saved);
const rows = form.optionRows!;
function built(change: Partial<SurveyForm>, existing: Json | undefined = saved): Json {
  const result = buildSurveyEntry(existing, { ...form, ...change });
  if (!result.ok) throw new Error(result.message);
  expect(SurveySchema.safeParse(result.entry).error).toBeUndefined();
  expect(typeof result.entry["enabled"]).toBe("boolean");
  return result.entry;
}
const refused = (change: Partial<SurveyForm>) => {
  const result = buildSurveyEntry(saved, { ...form, ...change });
  return result.ok ? "accepted" : result.message;
};
const draftOf = (...edits: [DraftDomain, Json, Json | null][]) =>
  edits.reduce<WorkspaceDraft | null>(
    (draft, [domain, entry, from]) => stageDomainEdit(draft, domain, base, createEdit(entry, from)),
    null,
  )!;

describe("survey entries", () => {
  it("changes only what the form shows and keeps option keys", () => {
    expect(built({})).toEqual(saved);
    const relabeled = rows.map((row) =>
      row.key === "social" ? { ...row, label: "Creators" } : row,
    );
    expect(
      built({ prompt: "Where from?", optionRows: [...relabeled, { label: "Trade show" }] }),
    ).toEqual({
      ...saved,
      prompt: "Where from?",
      options: [
        { key: "search", label: "Search" },
        { key: "social", label: "Creators" },
        { key: "friend", label: "Friend or family" },
        { key: "trade-show", label: "Trade show" },
      ],
    });
    expect(surveyAdvancedSettings(saved)).toEqual([
      "follow-up questions",
      "target countries",
      "target products",
      "excluded order tags",
      "custom metafield target",
      "auto-apply coupon",
    ]);
    expect(surveyAdvancedSettings(sample.surveys[0] as unknown as Json)).toEqual([]);
  });

  it("refuses to remove an answer that a follow-up depends on", () => {
    const without = rows.filter((row) => row.key !== "social");
    expect(refused({ optionRows: without, maxSelections: "" })).toContain(
      "depends on option social",
    );
    expect(refused({ questionType: "nps" })).toContain("depends on option social");
    const onOther = {
      ...saved,
      followUpQuestions: [{ parentOptionKey: "other", prompt: "Where?", allowFreeText: true }],
    };
    expect(buildSurveyEntry(onOther, { ...form, allowOther: false })).toMatchObject({
      ok: false,
      message: expect.stringContaining("depends on option other"),
    });
    const { followUpQuestions: _followUps, ...free } = saved;
    expect(built({ optionRows: without, allowOther: false }, free)).toMatchObject({
      allowOther: false,
      options: without,
    });
  });

  it("validates the selection limit against the options offered", () => {
    for (const maxSelections of ["0", "4", "1.5", "two"])
      expect(refused({ maxSelections })).toBe(
        "Enter max selections as a whole number from 1 to 3.",
      );
    expect(built({ maxSelections: "3" })["maxSelections"]).toBe(3);
    expect(built({ maxSelections: " " })).not.toHaveProperty("maxSelections");
    expect(built({ questionType: "single_choice", maxSelections: "99" })).not.toHaveProperty(
      "maxSelections",
    );
  });

  it("clears blank labels and drops the whole incentive with its coupon", () => {
    expect(built({ otherLabel: " " })).not.toHaveProperty("otherLabel");
    expect(refused({ otherLabel: "x".repeat(61) })).toContain("60 characters");
    expect(built({ incentiveLabel: "" })["incentive"]).toEqual({
      couponCode: "THANKS10",
      autoApply: true,
    });
    expect(refused({ incentiveLabel: "x".repeat(161) })).toContain("160 characters");
    expect(refused({ couponCode: "x".repeat(65) })).toContain("64 characters");
    expect(built({ couponCode: "" })).not.toHaveProperty("incentive");
  });

  it("gives new surveys a placement and status, and never invents changes to saved ones", () => {
    const minimal = buildSurveyEntry(undefined, surveyDefaults);
    expect(minimal).toMatchObject({
      ok: true,
      entry: { enabled: true, slot: "thank_you_after_details" },
    });
    const sparse: Json = {
      key: "sparse",
      enabled: true,
      slot: "thank_you_after_details",
      prompt: "Why?",
      options: rows.slice(0, 2),
    };
    expect(buildSurveyEntry(sparse, surveyFormFromEntry(sparse))).toEqual({
      ok: true,
      entry: sparse,
    });
  });

  it("duplicates into a disabled copy under a free key", () => {
    const original = structuredClone(saved);
    const copy = duplicateSurvey(saved, ["post-delivery", "post-delivery-copy"]);
    expect(copy).toEqual({ ...saved, key: "post-delivery-copy-2", enabled: false });
    (copy["options"] as Json[]).pop();
    expect(saved).toEqual(original);
    expect(duplicateSurvey({ ...saved, key: "a".repeat(128) }, [])["key"]).toHaveLength(128);
  });
});

describe("drafts across promos and surveys", () => {
  const promoEdit: Json = { ...savedPromo, messages: ["Edited"] };
  const surveyEdit: Json = { ...saved, prompt: "Edited?" };
  const both = draftOf(["promos", promoEdit, savedPromo], ["surveys", surveyEdit, saved]);

  it("keeps a promo and a survey with the same key apart", () => {
    expect(allStagedEdits(both)).toHaveLength(2);
    expect(applyStagedDraft(base.profile, both)).toEqual({
      ...base.profile,
      promoPlacements: [promoEdit],
      surveys: [surveyEdit],
    });
    const left = unstageDomainEdit(both, "promos", "post-delivery");
    expect(stagedDomainEdits(left, "surveys")).toHaveLength(1);
    expect(unstageDomainEdit(left, "surveys", "post-delivery")).toBeNull();

    const fresh = moved({ enabled: false }, { enabled: false });
    const off = draftOf(
      ["promos", { ...savedPromo, enabled: false, messages: ["x"] }, savedPromo],
      ["surveys", surveyEdit, saved],
    );
    expect(reconcileDraftWithBaseline(off, fresh).status).toBe("reapplicable");
    const clash = reconcileDraftWithBaseline(
      both,
      moved({ prompt: "Agent?" }, { messages: ["Agent"] }),
    );
    if (clash.status !== "conflict") throw new Error("Expected a conflict");
    expect(clash.conflicts.map(conflictId)).toEqual([
      "promos:post-delivery:messages",
      "surveys:post-delivery:prompt",
    ]);
    const settled = reconcileDraftWithBaseline(
      both,
      moved({ prompt: "Agent?" }, { messages: ["Agent"] }),
      { "promos:post-delivery:messages": "live", "surveys:post-delivery:prompt": "draft" },
    );
    expect(settled).toMatchObject({
      status: "reapplicable",
      draft: { promos: {}, surveys: { "post-delivery": { changedFields: { prompt: "Edited?" } } } },
    });
  });

  it("forgets published edits in each part separately", () => {
    const { promoPlacements } = applyStagedDraft(base.profile, both);
    const left = withoutPublished(both, { ...base.profile, promoPlacements });
    expect(left).toEqual({ ...both, promos: {} });
    expect(withoutPublished(both, applyStagedDraft(base.profile, both))).toBeNull();
  });

  it("takes both parts back out and keeps what was typed since", () => {
    const loaded = applyStagedDraft(base.profile, both);
    expect(revertStagedDraft(loaded, both, base.profile)).toEqual(base.profile);
    const typed = { ...loaded, surveys: [{ ...surveyEdit, targetCountries: ["CA"] }] };
    expect(revertStagedDraft(typed, both, base.profile)["surveys"]).toEqual([
      { ...saved, targetCountries: ["CA"] },
    ]);
    // A type changed by the draft itself is undone field by field too.
    const toSingle = built({ questionType: "single_choice" });
    const retyped = draftOf(["surveys", toSingle, saved]);
    const handEdited = { ...loaded, surveys: [{ ...toSingle, targetCountries: ["CA"] }] };
    expect(revertStagedDraft(handEdited, retyped, base.profile)["surveys"]).toEqual([
      { ...saved, targetCountries: ["CA"] },
    ]);
  });

  it("reads drafts stored before surveys and rejects damaged ones", () => {
    expect(parseDraft(JSON.stringify(both))).toEqual(both);
    const { surveys: _surveys, ...legacy } = draftOf(["promos", promoEdit, savedPromo]);
    expect(parseDraft(JSON.stringify(legacy))).toEqual({ ...legacy, surveys: {} });

    const { enabled: _enabled, ...noEnabled } = surveyEdit;
    for (const entry of [
      noEnabled,
      { ...surveyEdit, key: "other" },
      { ...surveyEdit, options: [] },
      { ...surveyEdit, extra: true },
      { ...surveyEdit, questionType: "nps" },
      { ...surveyEdit, options: rows.filter((row) => row.key !== "social") },
    ]) {
      const edit = { ...both.surveys["post-delivery"], entry };
      const text = JSON.stringify({ ...both, surveys: { "post-delivery": edit } });
      expect(parseDraft(text), JSON.stringify(entry)).toBeNull();
    }
    for (const surveys of [null, [], "x"])
      expect(parseDraft(JSON.stringify({ ...both, surveys }))).toBeNull();
  });

  it.each<[string, Json, Json]>([
    [
      "the live question type changed",
      { prompt: "Mine?" },
      { questionType: "single_choice", maxSelections: undefined },
    ],
    [
      "live added a follow-up to an option the draft removed",
      { options: [rows[0], rows[1]] },
      {
        followUpQuestions: [
          { parentOptionKey: "friend", prompt: "Who?", allowFreeText: true },
          { parentOptionKey: "social", prompt: "Which app?", allowFreeText: true },
        ],
      },
    ],
    [
      "live raised the limit above the options the draft kept",
      { options: [rows[0], rows[1]] },
      { maxSelections: 3 },
    ],
  ])("asks about the whole survey when %s", (_name, mine, theirs) => {
    const entry = { ...saved, ...mine };
    const draft = draftOf(["surveys", entry, saved]);
    const fresh = moved(theirs);
    const result = reconcileDraftWithBaseline(draft, fresh);
    expect(result).toMatchObject({
      status: "conflict",
      conflicts: [{ domain: "surveys", key: "post-delivery", field: "*", draftValue: entry }],
    });
    const id = "surveys:post-delivery:*";
    expect(reconcileDraftWithBaseline(draft, fresh, { [id]: "live" })).toMatchObject({
      draft: { surveys: {} },
    });
    const kept = reconcileDraftWithBaseline(draft, fresh, { [id]: "draft" });
    if (kept.status !== "reapplicable") throw new Error("Unexpected conflict");
    expect(findSurvey(applyStagedDraft(fresh.profile, kept.draft), "post-delivery")).toEqual(entry);
  });

  it("asks before restoring a removed survey, and merges unrelated live changes", () => {
    const draft = draftOf(["surveys", surveyEdit, saved]);
    const removed = { version: 8, digest: D2, profile: { ...base.profile, surveys: [] } };
    expect(reconcileDraftWithBaseline(draft, removed)).toMatchObject({
      conflicts: [{ field: "*", liveValue: null }],
    });
    const merged = reconcileDraftWithBaseline(draft, moved({ targetCountries: ["CA"] }));
    if (merged.status !== "reapplicable") throw new Error("Unexpected conflict");
    expect(merged.draft.surveys["post-delivery"]!.entry).toEqual({
      ...surveyEdit,
      targetCountries: ["CA"],
    });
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
function button(name: string) {
  const match = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === name || b.getAttribute("aria-label") === name,
  );
  if (!match) throw new Error("No button " + name);
  return match;
}
const click = (name: string) => act(async () => button(name).click());
const field = (label: string) =>
  [...container.querySelectorAll("label")]
    .find((node) => node.textContent?.startsWith(label))
    ?.querySelector<HTMLInputElement | HTMLSelectElement>("input, select");
function enter(label: string, value: string) {
  const node = field(label)!;
  const select = node instanceof HTMLSelectElement;
  const proto = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  return act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });
}

describe("survey preview", () => {
  const frame = ".preview-frame";
  const count = (selector: string) => container.querySelectorAll(`${frame} ${selector}`).length;
  const typed = (questionType: string): Json => {
    const { maxSelections: _max, followUpQuestions: _followUps, ...rest } = saved;
    return { ...rest, questionType };
  };

  it("draws every question type", async () => {
    await mount(<SurveyPreview entry={saved} />);
    expect(shown()).toContain("Simulated checkout survey preview");
    expect(shown(frame)).toContain("Order status page");
    expect(shown(frame)).toContain("Choose up to 2.");
    expect(shown(frame)).toContain("Somewhere else");
    expect(count("[type=checkbox]")).toBe(4);
    expect(button("Submit response").disabled).toBe(true);

    await mount(<SurveyPreview entry={{ ...typed("single_choice"), allowOther: false }} />);
    expect(count("[type=radio]")).toBe(3);
    expect(shown(frame)).not.toContain("Somewhere else");
    await mount(<SurveyPreview entry={typed("nps")} />);
    expect(count(".preview-scores button")).toBe(11);
    expect(shown(frame)).toContain("0: not at all likely");
    await click("10");
    expect(button("10").getAttribute("aria-pressed")).toBe("true");
    await mount(<SurveyPreview entry={typed("open_ended")} />);
    expect(count("textarea")).toBe(1);
    await mount(<SurveyPreview entry={typed("date")} />);
    expect(count("[type=date]")).toBe(1);
  });

  it("compares devices and shows the coupon only after submitting", async () => {
    await mount(<SurveyPreview entry={{ ...saved, enabled: false }} />);
    expect(shown()).toContain("Shoppers will not see this survey until you enable it.");
    expect(shown(frame)).not.toContain("THANKS10");
    await click("Compare devices");
    expect(
      [...container.querySelectorAll<HTMLElement>(frame)].map((node) => node.dataset["device"]),
    ).toEqual(["desktop", "mobile"]);
    await enter("Shopper state", "submitted");
    for (const node of container.querySelectorAll(frame)) {
      expect(node.textContent).toContain("Thanks for sharing!");
      expect(node.textContent).toContain("10% offTHANKS10");
    }
    const { incentive: _incentive, ...plain } = saved;
    await mount(<SurveyPreview entry={plain} />);
    expect(shown(frame)).toContain("Thanks for sharing!");
    expect(shown(frame)).not.toContain("THANKS10");
  });
});

const page = (over: Partial<Parameters<typeof SurveysWorkspace>[0]> = {}) => (
  <ConvertShell reportingConfigured workspaceConfigured>
    <SurveysWorkspace
      source="live"
      version={7}
      digest={D1}
      profile={profile}
      applyEnabled
      tenantId={STORE}
      initialNew={false}
      summaries={[]}
      {...over}
    />
  </ConvertShell>
);
const editing = { initialEditKey: "post-delivery", summaries: undefined };

function fakeApi(live: { version: number; digest: string; profile: Json }) {
  const applied: Json[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/config/baseline"))
        return Response.json({ source: "live", applyEnabled: true, shopDomain: null, ...live });
      const body = JSON.parse(String(init?.body)) as Json;
      if (url.startsWith("/api/config/plan")) {
        const plan = review(body, live.profile as never);
        return plan.valid
          ? Response.json({ ...plan, currentDigest: live.digest })
          : Response.json({ error: "Check the profile." }, { status: 422 });
      }
      applied.push(body);
      return Response.json({ applied: true, noOp: false, version: live.version + 1, digest: D3 });
    }),
  );
  return applied;
}

describe("surveys workspace", () => {
  it("edits, previews, stages and publishes without touching advanced settings", async () => {
    const applied = fakeApi(base);
    await mount(page(editing));
    expect(shown("h1")).toBe("Edit survey");
    expect(container.querySelector(".aui-shell")!.hasAttribute("data-focus-mode")).toBe(true);
    expect(container.querySelector('.back-link[href="/surveys"] svg')).not.toBeNull();
    expect(shown()).toContain(
      "Preserving advanced settings: follow-up questions, target countries",
    );
    await enter("Prompt", "Where did you find us?");
    expect(shown(".preview-frame")).toContain("Where did you find us?");
    await click("Remove option Social media");
    expect(shown('[role="alert"]')).toContain("depends on option social");
    expect(button("Stage changes").disabled).toBe(true);
    await click("Reset edits");
    await enter("Prompt", "Where did you find us?");
    await click("Stage changes");
    expect(shown(".save-bar")).toContain("1 unsaved change");
    expect(container.querySelector("main .save-bar")).toBeNull();
    await click("Review & publish");
    expect(shown("dialog")).toContain(
      "prompt: How did you hear about us? -> Where did you find us?",
    );
    await click("Apply 1 change");
    expect(applied[0]).toMatchObject({ expectedVersion: 7, expectedDigest: D1 });
    expect(findSurvey(applied[0]!["profile"] as Json, "post-delivery")).toEqual({
      ...saved,
      prompt: "Where did you find us?",
    });
    expect(sessionStorage).toHaveLength(0);
  });

  it("names a conflicting survey field in plain words", async () => {
    fakeApi(moved({ options: rows.slice(0, 2), slot: "thank_you_after_details" }));
    await mount(page(editing));
    await enter("Option 3", "A friend");
    await enter("Placement slot", "thank_you_after_details");
    await click("Stage changes");
    await click("Review & publish");
    expect(shown("dialog")).toMatch(/Live store value ?Search, Social media/);
    expect(shown("dialog")).toMatch(/Your draft value ?Search, Social media, A friend/);
    expect(shown("dialog h3")).toBe("Options");
    await click("Keep my edit");
    expect(button("Apply 1 change").disabled).toBe(false);
  });

  it("creates a survey and refuses a key that is taken", async () => {
    await mount(page({ initialNew: true, summaries: undefined }));
    expect(shown("h1")).toBe("New survey");
    expect(field("Max selections")).toBeUndefined();
    await enter("Question type", "multi_response");
    expect(field("Max selections")).toBeDefined();
    await enter("Question type", "open_ended");
    expect(container.querySelector(".option-rows")).toBeNull();
    await enter("Survey key", "post-delivery");
    expect(shown()).toContain("Key post-delivery already exists. Choose another key.");
    await enter("Survey key", "feedback");
    await click("Stage changes");
    expect(router.replace).toHaveBeenCalledWith("/surveys?edit=feedback");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "surveys");
    expect(edit).toMatchObject({ mode: "create", entry: { questionType: "open_ended" } });
    expect(edit!.entry).not.toHaveProperty("options");
  });

  it("lists drafts beside live results and keeps results without a survey", async () => {
    const summary = {
      questionType: "multi_response" as const,
      medianSubmitDeltaMs: null,
      surveyKey: "post-delivery",
      prompt: "How did you hear about us?",
      slot: "order_status_after_details",
      enabled: true,
      impressions: 10,
      responses: 5,
      responseRatePct: 50,
      clarificationsCount: 0,
      currencyCode: "USD",
      options: [
        {
          key: "search",
          label: "Search",
          count: 5,
          attributedRevenueCents: 1250,
          sharePct: 100,
          clarificationsCount: 0,
        },
      ],
    };
    const retired = { ...summary, surveyKey: "retired", prompt: "Retired question?" };
    const list = { summaries: [summary, retired], days: 14 };
    await mount(page(list));
    expect(shown("main")).toContain("$12.50");
    expect(shown("main")).toContain("Last 14 days");
    expect(shown("main")).toContain("Retired question?");
    expect(container.querySelector('[aria-label="Edit retired"]')).toBeNull();
    await click("Duplicate post-delivery");
    expect(router.push).toHaveBeenCalledWith("/surveys?edit=post-delivery-copy");
    expect(stagedDomainEdits(readStoredDraft(SCOPE), "surveys")[0]).toMatchObject({
      mode: "create",
      entry: { enabled: false },
    });
    expect(shown("main")).toContain("No responses yet");
    expect(shown("main")).toContain("Unsaved draft");
    await mount(page({ initialEditKey: "post-delivery-copy" }));
    expect(shown("h1")).toBe("Edit survey");
    await mount(page(list));
    // Going back must list the draft, not open it again.
    expect(router.push).toHaveBeenCalledOnce();
    await click("Remove draft of post-delivery-copy");
    expect(container.querySelector(".save-bar")).toBeNull();
    expect(shown("main")).not.toContain("No responses yet");
  });

  it("explains an unknown key and links back", async () => {
    await mount(page({ initialEditKey: "nope" }));
    expect(shown("main")).toContain("No survey uses the key nope.");
    expect(container.querySelector('.warning a[href="/surveys"]')).not.toBeNull();
  });
});

describe("configuration handoff for surveys", () => {
  const source = () => container.querySelector<HTMLTextAreaElement>("#profile")!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        source(),
        value,
      );
      source().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
  const surveyOnly = draftOf(["surveys", { ...saved, prompt: "Edited?" }, saved]);
  const both = stageDomainEdit(
    surveyOnly,
    "promos",
    base,
    createEdit({ ...savedPromo, messages: ["Edited"] }, savedPromo),
  )!;
  const open = async (draft: WorkspaceDraft) => {
    fakeApi(base);
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    await mount(
      <ConvertShell reportingConfigured workspaceConfigured>
        <Editor
          initialProfile={JSON.stringify(profile)}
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

  it("names where the staged changes come from", async () => {
    await open(surveyOnly);
    expect(shown(".staged-banner")).toContain("You have 1 staged survey change from Surveys.");
    await act(async () => root.unmount());
    root = createRoot(container);
    await open(both);
    expect(shown(".staged-banner")).toContain("You have 2 staged changes from Promos and Surveys.");
  });

  it("loads and discards promos and surveys together", async () => {
    await open(both);
    const before = source().value;
    await click("Load staged changes");
    await settle();
    const loaded = JSON.parse(source().value) as Json;
    expect(findSurvey(loaded, "post-delivery")!["prompt"]).toBe("Edited?");
    expect(findPromo(loaded, "post-delivery")!["messages"]).toEqual(["Edited"]);
    expect(button("Apply").disabled).toBe(false);
    await click("Discard");
    expect(source().value).toBe(before);
    expect(sessionStorage).toHaveLength(0);
  });

  it("refuses a surveys value that is not a list and blocks Apply on a stuck Discard", async () => {
    await open(both);
    const broken = JSON.stringify({ ...base.profile, surveys: {} });
    await type(broken);
    await click("Load staged changes");
    expect(source().value).toBe(broken);
    expect(shown('[role="alert"]')).toBe(
      "Fix surveys in convert-profile.json (expected a list) before loading staged changes.",
    );
    await type(JSON.stringify(profile));
    await click("Load staged changes");
    await settle();
    const loaded = source().value;
    await type(broken);
    await click("Discard");
    expect(shown('[role="alert"]')).toContain("make promoPlacements and surveys lists");
    await type(loaded);
    await click("Dry-run plan");
    await settle();
    expect(button("Apply").disabled).toBe(true);
    await click("Discard");
    await settle();
    expect(JSON.parse(source().value)).toEqual(JSON.parse(JSON.stringify(profile)));
    expect(container.querySelector(".staged-banner")).toBeNull();
  });
});
