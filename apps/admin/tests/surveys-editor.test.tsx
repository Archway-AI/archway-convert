// @vitest-environment happy-dom
import "./form-controls";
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
  buildSurvey,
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
const questions = (prompt: string) => [{ parentOptionKey: "social", prompt, allowFreeText: true }];

const draftOf = (...edits: [DraftDomain, Json, Json | null][]) =>
  edits.reduce<WorkspaceDraft | null>(
    (draft, [domain, entry, from]) => stageDomainEdit(draft, domain, base, createEdit(entry, from)),
    null,
  )!;

function reverted(...args: Parameters<typeof revertStagedDraft>): Json {
  const result = revertStagedDraft(...args);
  if (!result.ok) throw new Error("Unresolved: " + JSON.stringify(result.unresolved));
  return result.profile;
}
const { followUpQuestions: _omitted, ...plain } = saved;
const other = { key: "other", label: "Something else" };
const RESERVED = "The key 'other' is reserved when Allow Other is enabled.";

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
      "depends on the answer “Social media”",
    );
    expect(refused({ questionType: "nps" })).toContain("depends on the answer “Social media”");
    const onOther = {
      ...saved,
      followUpQuestions: [{ parentOptionKey: "other", prompt: "Where?", allowFreeText: true }],
    };
    expect(buildSurveyEntry(onOther, { ...form, allowOther: false })).toMatchObject({
      ok: false,
      message: expect.stringContaining("depends on the answer “Somewhere else”"),
    });
    const { followUpQuestions: _followUps, ...free } = saved;
    expect(built({ optionRows: without, allowOther: false }, free)).toMatchObject({
      allowOther: false,
      options: without,
    });
  });

  it("validates the selection limit against the options offered", () => {
    for (const maxSelections of ["0", "5", "1.5", "two"])
      expect(refused({ maxSelections })).toBe(
        "Enter max selections as a whole number from 1 to 4.",
      );
    // The write-in choice counts as one more answer.
    expect(built({ maxSelections: "4" })["maxSelections"]).toBe(4);
    expect(refused({ allowOther: false, maxSelections: "4" })).toContain("from 1 to 3.");
    const twenty = Array.from({ length: 20 }, (_, i) => ({ key: `o${i}`, label: `Option ${i}` }));
    const many = buildSurveyEntry(plain, { ...form, optionRows: twenty, maxSelections: "21" });
    expect(many).toMatchObject({ message: expect.stringContaining("from 1 to 20.") });
    expect(built({ maxSelections: " " })).not.toHaveProperty("maxSelections");
    expect(built({ questionType: "single_choice", maxSelections: "99" })).not.toHaveProperty(
      "maxSelections",
    );
  });

  it("counts only the options Commerce delivers toward the selection limit", () => {
    const options = [rows[0]!, rows[1]!, { key: "a".repeat(65), label: "Podcast" }];
    const long = { ...plain, options };
    const change = { ...form, optionRows: options };
    expect(buildSurveyEntry(long, { ...change, maxSelections: "4" })).toMatchObject({
      message: "Enter max selections as a whole number from 1 to 3.",
    });
    expect(built({ optionRows: options, maxSelections: "3" }, long)["options"]).toEqual(options);
    const links = ["https://a.example", "www.b.example"].map((label) => ({ label }));
    expect(refused({ optionRows: links, allowOther: false, maxSelections: "1" })).toContain(
      "Archway Commerce cannot show any of these options.",
    );
  });

  it("refuses to keep a hidden selection limit above the options left", () => {
    const options = [...rows, { key: "podcast", label: "Podcast" }];
    const four = { ...plain, allowOther: false, maxSelections: 4, options };
    const kept = { ...surveyFormFromEntry(four), optionRows: options.slice(0, 2) };
    const message =
      "Max selections is 4, which exceeds the 2 available choices. Keep more options or update max selections in the Surveys editor.";
    const fourProfile = { ...base.profile, surveys: [four] };
    expect(buildSurvey(fourProfile, kept)).toEqual({ ok: false, message });
    const { maxSelections: _hidden, ...hidden } = kept;
    expect(buildSurveyEntry(four, hidden)).toEqual({ ok: false, message });
    expect(buildSurveyEntry(four, { ...kept, maxSelections: "2" }).ok).toBe(true);
  });

  it("reserves the key other for the write-in choice", () => {
    const labels = [{ label: "Search" }, { label: "Other" }];
    expect(refused({ optionRows: labels })).toContain(RESERVED);
    for (const allowOther of [true, undefined])
      expect(
        buildSurveyEntry(undefined, {
          ...surveyDefaults,
          options: "Search, Other",
          ...(allowOther === undefined ? {} : { allowOther }),
        }),
      ).toMatchObject({ ok: false, message: expect.stringContaining(RESERVED) });

    const withOther = { ...plain, allowOther: false, options: [rows[0], rows[1], other] };
    expect(
      built({ optionRows: [rows[0]!, rows[1]!, other], allowOther: false }, withOther),
    ).toEqual(withOther);
    const toggled = { ...surveyFormFromEntry(withOther), allowOther: true };
    expect(buildSurveyEntry(withOther, toggled)).toMatchObject({
      ok: false,
      message: expect.stringContaining(RESERVED),
    });
    expect(built({ questionType: "nps" }, withOther)).not.toHaveProperty("options");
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
    expect(reverted(loaded, both, base.profile)).toEqual(base.profile);
    const typed = { ...loaded, surveys: [{ ...surveyEdit, targetCountries: ["CA"] }] };
    expect(reverted(typed, both, base.profile)["surveys"]).toEqual([
      { ...saved, targetCountries: ["CA"] },
    ]);
    // A type changed by the draft itself is undone field by field too.
    const toSingle = built({ questionType: "single_choice" });
    const retyped = draftOf(["surveys", toSingle, saved]);
    const handEdited = { ...loaded, surveys: [{ ...toSingle, targetCountries: ["CA"] }] };
    expect(reverted(handEdited, retyped, base.profile)["surveys"]).toEqual([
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
      { maxSelections: 4 },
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

  it("asks when live turns on the write-in choice under a drafted Other option", () => {
    const off = { ...plain, allowOther: false };
    const named = { ...off, options: [...rows, other] };
    const fresh = moved(off);
    const draft = draftOf(["surveys", named, off]);
    expect(reconcileDraftWithBaseline(draft, fresh).status).toBe("reapplicable");
    const on = { ...fresh, profile: { ...fresh.profile, surveys: [plain] } };
    expect(reconcileDraftWithBaseline(draft, on)).toMatchObject({
      status: "conflict",
      conflicts: [{ field: "*", liveValue: plain, draftValue: named }],
    });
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
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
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
    (b) =>
      b.textContent === name ||
      (name === "Publish" && /^Publish \d+ changes?$/.test(b.textContent ?? "")) ||
      b.getAttribute("aria-label") === name,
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

const typed = (questionType: string): Json => {
  const { maxSelections: _max, followUpQuestions: _followUps, ...rest } = saved;
  return { ...rest, questionType };
};

describe("survey preview", () => {
  const frame = ".preview-frame";
  const count = (selector: string) => container.querySelectorAll(`${frame} ${selector}`).length;
  it("draws every question type", async () => {
    await mount(<SurveyPreview entry={saved} />);
    expect(shown()).toContain("Show the preview as");
    expect(container.querySelector("[data-slot=card]:has(.device-heading)")?.textContent).toContain(
      "Show the preview as",
    );
    expect(shown(frame)).toContain("Order status page");
    expect(shown(frame)).toContain("Choose up to two answers.");
    expect(shown(frame)).toContain("Somewhere else");
    expect(count("[role=checkbox]")).toBe(4);
    expect(button("Submit response").disabled).toBe(true);

    await mount(<SurveyPreview entry={{ ...typed("single_choice"), allowOther: false }} />);
    expect(count("[data-slot=radio-group] [type=radio]")).toBe(3);
    expect(shown(frame)).not.toContain("Somewhere else");
    await mount(<SurveyPreview entry={typed("nps")} />);
    expect((field("Score from 0 to 10") as HTMLSelectElement).options).toHaveLength(11);
    await enter("Score from 0 to 10", "10");
    expect(field("Score from 0 to 10")!.value).toBe("10");
    await mount(<SurveyPreview entry={typed("open_ended")} />);
    expect(count("textarea")).toBe(1);
    await mount(<SurveyPreview entry={typed("date")} />);
    expect(count('[placeholder="Choose date"]')).toBe(1);
  });

  it("lists the write-in choice once, under the label Commerce would use", async () => {
    const { otherLabel: _label, ...unlabeled } = saved;
    const options = [rows[0], rows[1], other];
    await mount(<SurveyPreview entry={{ ...unlabeled, options, maxSelections: 20 }} />);
    expect(count("[role=checkbox]")).toBe(3);
    expect(shown(frame)).toContain("Something else");
    expect(shown(frame)).toContain("Choose up to three answers.");
    expect(shown()).not.toContain("will not show this survey");

    await mount(<SurveyPreview entry={{ ...saved, options }} />);
    expect(count("[role=checkbox]")).toBe(3);
    expect(shown(frame)).toContain("Somewhere else");
    expect(shown(frame)).not.toContain("Something else");

    const two = { ...typed("single_choice"), options: [rows[0], other] };
    await mount(<SurveyPreview entry={two} />);
    expect(count("[data-slot=radio-group] [type=radio]")).toBe(2);
    expect(shown()).toContain("Archway Commerce will not show this survey.");
    await mount(<SurveyPreview entry={{ ...two, allowOther: false }} />);
    expect(count("[data-slot=radio-group] [type=radio]")).toBe(2);
    expect(shown()).not.toContain("will not show this survey");
  });

  it("leaves out options Commerce skips and says when too few remain", async () => {
    const long = { key: "a".repeat(65), label: "Podcast" };
    const link = { key: "site", label: "https://example.com" };
    const { followUpQuestions: _followUps, ...free } = saved;
    await mount(<SurveyPreview entry={{ ...free, options: [rows[0], long], maxSelections: 3 }} />);
    expect(shown()).toContain("Archway Commerce will not show this survey.");
    expect(shown()).toContain("Archway Commerce will skip Podcast.");
    expect(container.querySelector(".warning")?.textContent).toContain("Podcast");
    expect(shown(frame)).not.toContain("Podcast");
    expect(count("[role=checkbox]")).toBe(2);
    expect(shown(frame)).toContain("Choose up to two answers.");

    await mount(
      <SurveyPreview entry={{ ...free, options: [rows[0], rows[1], link], maxSelections: 4 }} />,
    );
    expect(shown()).not.toContain("will not show this survey");
    expect(shown()).toContain("Archway Commerce will skip https://example.com.");
    expect(shown(frame)).not.toContain("https://example.com");
    expect(shown(frame)).toContain("Choose up to three answers.");

    await mount(<SurveyPreview entry={{ ...free, otherLabel: "www.example.com" }} />);
    expect(shown(frame)).not.toContain("www.example.com");
    expect(shown(frame)).toContain("Other");
  });

  it.each<[string, Json, string]>([
    ["an oversized key", { key: "k".repeat(65) }, "Its key"],
    ["a reserved key", { key: "constructor" }, "Its key"],
    ["a link in the prompt", { prompt: "See https://example.com" }, "Its prompt"],
  ])("warns that Commerce skips a survey with %s", async (_name, change, reason) => {
    for (const entry of [saved, typed("nps")]) {
      await mount(<SurveyPreview entry={{ ...entry, ...change }} />);
      expect(shown()).toContain(`Archway Commerce will not show this survey. ${reason}`);
    }
  });

  it("compares devices and shows the coupon only after submitting", async () => {
    await mount(<SurveyPreview entry={{ ...saved, enabled: false }} />);
    expect(shown()).toContain("Shoppers will not see this survey until you enable it.");
    expect(shown(frame)).not.toContain("THANKS10");
    await click("Compare devices");
    expect(
      [...container.querySelectorAll<HTMLElement>(`dialog.device-comparison ${frame}`)].map(
        (node) => node.dataset["device"],
      ),
    ).toEqual(["desktop", "mobile"]);
    await click("Close");
    await enter("Show the preview as", "submitted");
    for (const node of container.querySelectorAll(frame)) {
      expect(node.textContent).toContain("Thank you");
      expect(node.textContent).toContain("10% offSample code · THANKS10");
    }
    const { incentive: _incentive, ...noCoupon } = saved;
    await mount(<SurveyPreview entry={noCoupon} />);
    expect(shown(frame)).toContain("Thank you");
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

const toggleOther = () => act(async () => (field("Allow “Other”") as HTMLInputElement).click());

/** The change plan in the open review, one [field, before, after] per setting. */
const reviewedChanges = () =>
  [...container.querySelectorAll("dialog .changes > li")].map((line) => [
    line.querySelector("strong")!.textContent,
    ...[...line.querySelectorAll("dl > div")].map((pair, i) => {
      expect(pair.querySelector("dt")!.textContent).toBe(["Before", "After"][i]);
      return pair.querySelector("dd")!.textContent;
    }),
  ]);

describe("surveys workspace", () => {
  it("edits, previews, stages and publishes without touching advanced settings", async () => {
    const applied = fakeApi(base);
    await mount(page(editing));
    expect(shown("h1")).toBe("How did you hear about us?");
    expect(container.querySelector(".convert-page")!.hasAttribute("data-focus-mode")).toBe(true);
    expect(container.querySelector('main a[href="/surveys"]')).not.toBeNull();
    expect(shown()).toContain("Unchanged advanced settings: follow-up questions, target countries");
    await enter("Question", "Where did you find us?");
    expect(shown(".preview-frame")).toContain("Where did you find us?");
    await click("Remove option Social media");
    expect(shown('[role="alert"]')).toContain("depends on the answer “Social media”");
    expect(button("Save draft").disabled).toBe(true);
    await click("Discard");
    await enter("Question", "Where did you find us?");
    await click("Save draft");
    expect(shown(".save-bar")).toContain("1 change not published yet");
    expect(container.querySelector(".convert-page .save-bar")).not.toBeNull();
    await click("Review changes");
    expect(reviewedChanges()).toEqual([
      ["Prompt", "How did you hear about us?", "Where did you find us?"],
    ]);
    await click("Publish 1 change");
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
    await enter("Placement", "thank_you_after_details");
    await click("Save draft");
    await click("Review changes");
    expect(shown("dialog")).toContain(
      "Live store valueSearch, Social mediaYour draft valueSearch, Social media, A friend",
    );
    const details = container.querySelectorAll("dialog details pre");
    expect(JSON.parse(details[0]!.textContent!)).toEqual(rows.slice(0, 2));
    expect(JSON.parse(details[1]!.textContent!)).toEqual([
      ...rows.slice(0, 2),
      { key: "friend", label: "A friend" },
    ]);
    expect(shown("dialog h3")).toBe("Options");
    await click("Keep my edit");
    expect(button("Publish 1 change").disabled).toBe(false);
  });

  it("names the answer on each side of a follow-up field conflict", async () => {
    const draft = draftOf(["surveys", { ...saved, followUpQuestions: questions("Mine?") }, saved]);
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    fakeApi(moved({ followUpQuestions: questions("Live?") }));
    await mount(page());
    await click("Review changes");
    expect(shown("dialog")).toContain("Live? (after Social media)");
    expect(shown("dialog")).toContain("Mine? (after Social media)");
  });
  it("shows every difference when the whole survey conflicts", async () => {
    const followUpQuestions = [
      { parentOptionKey: "social", prompt: "Which app?", allowFreeText: true },
      { parentOptionKey: "friend", prompt: "Who told you?", allowFreeText: true },
    ];
    fakeApi(moved({ followUpQuestions }));
    await mount(page(editing));
    await click("Remove option Friend or family");
    await click("Save draft");
    await click("Review changes");
    expect(shown("dialog h3")).toBe("Whole survey");
    const group = (name: string) => shown(`dialog [aria-label="${name} difference"]`);
    const kept = "Search, Social media";
    expect(group("Options")).toBe(
      `OptionsLive store value${kept}, Friend or familyYour draft value${kept}`,
    );
    const social = "Which app? (after Social media), free text on";
    expect(group("Follow-up questions")).toBe(
      `Follow-up questionsLive store value${social}; Who told you? (after Friend or family), free text onYour draft value${social}`,
    );
    expect(container.querySelectorAll('dialog [aria-label$=" difference"]')).toHaveLength(2);
    const [live, mine] = [...container.querySelectorAll("dialog details.technical pre")].map(
      (node) => JSON.parse(node.textContent!) as Json,
    );
    expect(live).toEqual({ ...saved, followUpQuestions });
    expect(mine).toEqual({ ...saved, options: rows.slice(0, 2) });
    expect(shown("dialog summary")).toBe("View full live and draft values");
    await click("Keep my edit");
    expect(button("Publish 1 change").disabled).toBe(false);
  });

  it("flags a skipped Commerce answer beside the field until corrected", async () => {
    await mount(page({ initialNew: true, summaries: undefined }));
    await enter("Option 1", "a".repeat(101));
    expect(shown(".answer-edit-row")).toContain("80 characters");
    expect(shown(".preview-stack")).toContain("Showing the last valid choices.");
    await enter("Option 1", "https://example.org");
    expect(container.querySelector(".device-heading")?.textContent).toContain("Compare devices");
    expect(shown(".answer-edit-row")).toContain("Commerce skips");
    expect(shown(".answer-edit-row .warning")).toContain("Commerce skips");
    await enter("Option 1", "Friends");
    expect(shown(".answer-edit-row")).not.toContain("Commerce skips");
  });

  it("refuses an option named Other while Allow Other is on", async () => {
    await mount(page({ initialNew: true, summaries: undefined }));
    await enter("Option 2", "Other");
    expect(shown('form [role="alert"]')).toContain(RESERVED);
    expect(button("Save draft").disabled).toBe(true);
    await toggleOther();
    expect(button("Save draft").disabled).toBe(false);
    await toggleOther();
    expect(shown('form [role="alert"]')).toContain(RESERVED);
    expect(button("Save draft").disabled).toBe(true);
  });

  it("creates a survey and refuses a key that is taken", async () => {
    await mount(page({ initialNew: true, summaries: undefined }));
    expect(shown("h1")).toBe("New survey");
    expect(
      [...container.querySelectorAll('a[href="/surveys"]')].some(
        (link) => link.textContent === "Cancel",
      ),
    ).toBe(true);
    expect(field("Survey ID")?.closest("details")?.open).toBe(true);
    expect(field("Most answers a shopper can choose")).toBeUndefined();
    await enter("Kind", "multi_response");
    expect(field("Most answers a shopper can choose")).toBeDefined();
    await enter("Kind", "open_ended");
    expect(container.querySelector(".option-rows")).toBeNull();
    await enter("Survey ID", "post-delivery");
    expect(shown()).toContain("Key post-delivery already exists. Choose another key.");
    await enter("Survey ID", "feedback");
    await click("Save draft");
    expect(router.replace).toHaveBeenCalledWith("/surveys?edit=feedback");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "surveys");
    expect(edit).toMatchObject({ mode: "create", entry: { questionType: "open_ended" } });
    expect(edit!.entry).not.toHaveProperty("options");
  });

  it("copies a stale draft as it was drafted", async () => {
    const mine = { ...saved, prompt: "Mine?" };
    const draft = draftOf(["surveys", mine, saved]);
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    const live = moved({ otherLabel: "Elsewhere" });
    await mount(page({ ...live, profile: live.profile as unknown as typeof profile }));
    await click("Duplicate post-delivery");
    const copy = stagedDomainEdits(readStoredDraft(SCOPE), "surveys").at(-1)!;
    expect(copy.entry).toEqual({ ...mine, key: "post-delivery-copy", enabled: false });
  });

  it("offers a retry in a survey report when only analytics fail", async () => {
    await mount(
      page({ reportKey: "post-delivery", summaries: undefined, reportError: "Unavailable" }),
    );
    expect(shown('[role="alert"]')).toContain("Try again");
    expect(shown("main")).not.toMatch(/No answers yet|No responses yet/);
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
    await mount(page({ ...list, reportKey: "post-delivery" }));
    expect(shown("main")).toContain("$12.50");
    await mount(page(list));
    expect(shown("main")).toContain("Last 14 days");
    expect(shown("main")).toContain("Retired question?");
    expect(container.querySelector('[aria-label="Edit retired"]')).toBeNull();
    await click("Duplicate post-delivery");
    expect(router.push).toHaveBeenCalledWith("/surveys?edit=post-delivery-copy");
    expect(stagedDomainEdits(readStoredDraft(SCOPE), "surveys")[0]).toMatchObject({
      mode: "create",
      entry: { enabled: false },
    });
    expect(shown("main")).toContain("Draft changes");
    await mount(page({ ...list, reportKey: "post-delivery-copy" }));
    expect(shown("main")).toContain("No responses yet");
    await mount(page({ initialEditKey: "post-delivery-copy" }));
    expect(shown("h1")).toBe("How did you hear about us?");
    await mount(page(list));
    // Going back must list the draft, not open it again.
    expect(router.push).toHaveBeenCalledOnce();
    await click("Remove draft of post-delivery-copy");
    expect(container.querySelector(".save-bar")).toBeNull();
    expect(shown("main")).not.toContain("No responses yet");
  });

  it("explains an unknown key and links back", async () => {
    await mount(page({ initialEditKey: "nope" }));
    expect(shown("main")).toContain("This survey may have been removed or renamed.");
    expect(container.querySelector('.warning a[href="/surveys"]')).not.toBeNull();
  });
});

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

describe("configuration handoff for surveys", () => {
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
    expect(shown(".staged-banner")).toContain("You have 1 draft change from Surveys.");
    await act(async () => root.unmount());
    root = createRoot(container);
    await open(both);
    expect(shown(".staged-banner")).toContain("You have 2 draft changes from Promos and Surveys.");
  });

  it("loads and discards promos and surveys together", async () => {
    await open(both);
    const before = source().value;
    await click("Load draft changes");
    await settle();
    const loaded = JSON.parse(source().value) as Json;
    expect(findSurvey(loaded, "post-delivery")!["prompt"]).toBe("Edited?");
    expect(findPromo(loaded, "post-delivery")!["messages"]).toEqual(["Edited"]);
    expect(button("Publish").disabled).toBe(false);
    await click("Discard all");
    expect(source().value).toBe(before);
    expect(sessionStorage).toHaveLength(0);
  });

  it("refuses a surveys value that is not a list and blocks Apply on a stuck Discard", async () => {
    await open(both);
    const broken = JSON.stringify({ ...base.profile, surveys: {} });
    await type(broken);
    await click("Load draft changes");
    expect(source().value).toBe(broken);
    expect(shown('[role="alert"]')).toBe(
      "Fix surveys in convert-profile.json (expected a list) before loading draft changes.",
    );
    await type(JSON.stringify(profile));
    await click("Load draft changes");
    await settle();
    const loaded = source().value;
    await type(broken);
    await click("Discard all");
    expect(shown('[role="alert"]')).toContain("make promoPlacements and surveys lists");
    await type(loaded);
    await click("Review changes");
    await settle();
    expect(button("Publish").disabled).toBe(true);
    await click("Discard all");
    await settle();
    expect(JSON.parse(source().value)).toEqual(JSON.parse(JSON.stringify(profile)));
    expect(container.querySelector(".staged-banner")).toBeNull();
  });

  const created = draftOf(["surveys", duplicateSurvey(saved, ["post-delivery"]), null]);
  it.each([
    ["edit", "post-delivery", surveyOnly],
    ["create", "post-delivery-copy", created],
  ])("keeps Apply off when a loaded %s was renamed before Discard", async (_mode, key, draft) => {
    await open(draft);
    const before = source().value;
    await click("Load draft changes");
    await settle();
    const loaded = source().value;
    const list = loaded.indexOf('"surveys"');
    const rename = () =>
      type(
        loaded.slice(0, list) +
          loaded.slice(list).replace(`"key": "${key}"`, '"key": "renamed-survey"'),
      );
    await rename();
    await click("Review changes");
    await settle();
    expect(button("Publish").disabled).toBe(false);
    await click("Discard all");
    expect(findSurvey(JSON.parse(source().value) as Json, "renamed-survey")).toBeDefined();
    expect(shown('[role="alert"]')).toContain(`Source JSON no longer has survey ${key}.`);
    expect(button("Publish").disabled).toBe(true);
    await click("Review changes");
    await settle();
    expect(shown()).toContain("Publish is off until the discarded survey changes are removed.");
    expect(button("Publish").disabled).toBe(true);

    await type(loaded + "\n");
    await click("Discard all");
    await settle();
    expect(JSON.parse(source().value)).toEqual(JSON.parse(before));
    expect(container.querySelector(".staged-banner")).toBeNull();
  });

  it("restores the text from before loading when Discard is stuck", async () => {
    await open(created);
    const before = source().value;
    await click("Load draft changes");
    await settle();
    await type(source().value.replace("post-delivery-copy", "renamed-survey"));
    await click("Discard all");
    await click("Restore Source JSON to before load");
    await settle();
    expect(source().value).toBe(before);
    expect(shown()).toContain("Your store settings are up to date.");
    expect(container.querySelector(".staged-banner")).toBeNull();
  });
});
