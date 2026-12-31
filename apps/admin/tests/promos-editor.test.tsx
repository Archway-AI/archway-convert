// @vitest-environment happy-dom
import "./form-controls";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConvertProfile } from "@archwayai/convert-config/schema";
import type { ProfileDiffPlan } from "@archwayai/convert-config";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/promos", useRouter: () => router }));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import Editor from "../src/app/config/editor";
import {
  advancedSettings,
  buildPromoEntry,
  duplicatePromo,
  promoFormFromEntry,
  popupFields,
  uniqueKey,
  type Json,
} from "../src/app/config/promo-builder";
import {
  applyStagedPromos,
  createEdit,
  draftStorageKey,
  findPromo,
  parseDraft,
  readStoredDraft,
  revertStagedDraft,
  reconcileDraftWithBaseline,
  stagedEdits,
  stageEdit,
  unstageEdit,
  withoutPublished,
  type PromoDraft,
} from "../src/app/draft-store";
import { draftScope } from "../src/app/draft-scope";
import { EditorExtrasTarget } from "../src/app/editor-extras";
import { PromoPreview } from "../src/app/promos/promo-preview";
import { simulateCountdown } from "../src/app/promos/simulate";
import { PromosWorkspace } from "../src/app/promos/promos-workspace";
import { ConvertShell } from "../src/app/shell";
import { review } from "../src/plan";
import { sample } from "../src/sample";

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);
const D3 = "3".repeat(64);
const STORE_A = "2addbd77-1599-4bd3-953b-24a2e136b818";
const STORE_B = "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11";
const NOW = Date.parse("2026-12-20T00:00:00Z");

const bar: Json = {
  kind: "promo_bar",
  key: "winter-bar",
  enabled: true,
  experimentKey: "studio-edit",
  currencyCode: "EUR",
  targeting: { countries: ["DE"], pathPrefixes: ["/collections"], suppressOnPaths: ["/cart"] },
  messages: ["Spend {remaining} more for free shipping", "Two", "Three", "Four"],
  completedMessage: "Shipping is on us",
  freeShippingThresholdCents: 8000,
  countdown: {
    mode: "fixed",
    endsAtIso: "2026-12-22T01:02:03Z",
    onExpire: "show_expired_message",
    expiredMessage: "This offer has ended",
  },
};
const overlay: Json = {
  kind: "promo_overlay",
  key: "vip_overlay",
  enabled: true,
  heading: "Join the list",
  body: "Early access to new glazes.",
  badge: "VIP",
  triggers: [{ type: "scroll_percent", minPercent: 60 }],
  frequency: { cooldownHours: 24 },
  leadCapture: {
    channels: ["email", "sms"],
    consentRequired: true,
    consentText: "I agree to messages.",
    submitLabel: "Sign me up",
  },
  incentive: { couponCode: "VIP10", label: "10% off" },
};

function parsed(promoPlacements: readonly Json[]) {
  const result = parseConvertProfile({ ...structuredClone(sample), promoPlacements });
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.value;
}
const profile = parsed([bar, overlay]);
const base = { version: 7, digest: D1, profile: profile as Json };

/** The baseline after someone else changed one promo. */
const moved = (key: string, change: Json) => ({
  version: 8,
  digest: D2,
  profile: {
    ...base.profile,
    promoPlacements: [bar, overlay].map((p) => (p["key"] === key ? { ...p, ...change } : p)),
  } as Json,
});
const edited = (entry: Json, change: Json) => createEdit({ ...entry, ...change }, entry);
const draftOf = (...edits: Parameters<typeof stageEdit>[2][]) =>
  edits.reduce<PromoDraft | null>((draft, edit) => stageEdit(draft, base, edit), null)!;
const newMessages = ["Edited", "Two", "Three", "Four"];

function reverted(...args: Parameters<typeof revertStagedDraft>): Json {
  const result = revertStagedDraft(...args);
  if (!result.ok) throw new Error("Unresolved: " + JSON.stringify(result.unresolved));
  return result.profile;
}

describe("promo patches", () => {
  it("preserves trigger order, relay, targeting and cooldown limits on popup edits", () => {
    for (const triggers of [
      [
        { type: "dwell_seconds", minSeconds: 0 },
        { type: "scroll_percent", minPercent: 70 },
        { type: "exit_intent" },
      ],
      [{ type: "cart_value", minCents: 5000 }, { type: "exit_intent" }],
      [
        { type: "dwell_seconds", minSeconds: 5 },
        { type: "dwell_seconds", minSeconds: 7 },
      ],
    ]) {
      const current = {
        ...overlay,
        triggers,
        frequency: { cooldownHours: 0.5, maxImpressions: 4 },
        targeting: {
          countries: ["CA"],
          devices: ["mobile"],
          suppressOnPaths: ["/cart", "/checkout"],
        },
        leadCapture: { ...(overlay["leadCapture"] as Json), privacyPolicyHref: "/privacy" },
      };
      expect(advancedSettings(current).some((value) => value.includes("extra trigger"))).toBe(
        !popupFields(current).simple,
      );
      const form = {
        ...promoFormFromEntry(current),
        popup: popupFields(current),
        heading: "Updated",
      };
      expect(buildPromoEntry(current, form)).toEqual({
        ok: true,
        entry: { ...current, heading: "Updated" },
      });
      expect(
        buildPromoEntry(current, {
          ...form,
          popup: { ...form.popup, hidden: "https://outside.invalid" },
        }),
      ).toMatchObject({ ok: false });
    }
  });
  it("changes only the first message of an agent-authored bar", () => {
    const built = buildPromoEntry(bar, { ...promoFormFromEntry(bar), message: "Edited" });
    if (!built.ok) throw new Error(built.message);
    expect(built.entry).toEqual({ ...bar, messages: newMessages });
    const edit = createEdit(built.entry, bar);
    expect(edit).toMatchObject({ mode: "edit", removedFields: [] });
    expect(edit.changedFields).toEqual({ messages: newMessages });

    const candidate = applyStagedPromos(base.profile, draftOf(edit));
    const { promoPlacements, ...rest } = candidate;
    const { promoPlacements: _before, ...untouched } = base.profile;
    expect(rest).toEqual(untouched);
    expect(promoPlacements).toEqual([{ ...bar, messages: newMessages }, overlay]);
    expect(parseConvertProfile(candidate).ok).toBe(true);
    expect(advancedSettings(bar)).toEqual([
      "experiment key",
      "targeting",
      "currency",
      "2 extra messages",
    ]);
  });

  it("records cleared fields and forgets an edit that was typed back", () => {
    const { completedMessage: _gone, ...without } = bar;
    const draft = draftOf(createEdit(without, bar));
    expect(stagedEdits(draft)[0]).toMatchObject({
      changedFields: {},
      removedFields: ["completedMessage"],
    });
    expect(findPromo(applyStagedPromos(base.profile, draft), "winter-bar")).toEqual(without);
    expect(stageEdit(draft, base, createEdit(bar, bar))).toBeNull();
    expect(unstageEdit(draft, "winter-bar")).toBeNull();
  });

  it("duplicates into a disabled draft without touching the original", () => {
    const original = structuredClone(bar);
    const copy = duplicatePromo(bar, ["winter-bar"]);
    const { experimentKey: _experiment, ...rest } = bar;
    expect(copy).toEqual({ ...rest, key: "winter-bar-copy", enabled: false });
    expect(duplicatePromo(bar, ["winter-bar", "winter-bar-copy"])["key"]).toBe("winter-bar-copy-2");
    expect(bar).toEqual(original);
    const long = "a".repeat(128);
    const taken = duplicatePromo({ ...bar, key: long }, [])["key"] as string;
    expect(taken).toHaveLength(128);
    expect(uniqueKey(taken, [taken])).toHaveLength(128);

    const candidate = applyStagedPromos(base.profile, draftOf(createEdit(copy, null)));
    expect(candidate["promoPlacements"]).toEqual([bar, overlay, copy]);
    expect(parseConvertProfile(candidate).ok).toBe(true);
  });

  it("takes loaded edits back out and keeps everything typed since", () => {
    const created = { ...overlay, key: "fresh" };
    const { completedMessage: _gone, ...cleared }: Json = { ...bar, messages: newMessages };
    const draft = draftOf(createEdit(cleared, bar), createEdit(created, null));
    const loaded = applyStagedPromos(base.profile, draft);
    expect(reverted(loaded, draft, base.profile)).toEqual(base.profile);

    // Another setting of a loaded promo, and another promo, were edited by hand.
    const typed = {
      ...loaded,
      promoPlacements: [
        { ...cleared, targeting: { countries: ["FR"] } },
        { ...overlay, heading: "Typed" },
        created,
      ],
    };
    expect(reverted(typed, draft, base.profile)["promoPlacements"]).toEqual([
      { ...bar, targeting: { countries: ["FR"] } },
      { ...overlay, heading: "Typed" },
    ]);

    const only = draftOf(createEdit(created, null));
    const none = { schemaVersion: 1 };
    expect(reverted(applyStagedPromos(none, only), only, none)).toEqual(none);
  });

  it("never replaces a promoPlacements value that is not a list", () => {
    const malformed = { promoPlacements: { manual: true } };
    const draft = draftOf(edited(bar, { messages: newMessages }));
    expect(applyStagedPromos(malformed, draft)).toBe(malformed);
    expect(revertStagedDraft(malformed, draft, base.profile)).toMatchObject({
      ok: false,
      unresolved: [{ domain: "promos", key: "winter-bar", matches: 0 }],
    });
  });

  it("stages promos whose keys shadow object members", () => {
    const entry = { ...overlay, key: "constructor" };
    const draft = draftOf(createEdit(entry, null));
    expect(parseDraft(JSON.stringify(draft))).toEqual(draft);
    expect(applyStagedPromos(base.profile, draft)["promoPlacements"]).toHaveLength(3);
    expect(reconcileDraftWithBaseline(draft, moved("", {}))).toMatchObject({
      status: "reapplicable",
    });
  });
});

describe("conflict recovery", () => {
  const draft = draftOf(edited(bar, { messages: newMessages }));

  it("merges changes to other promos and to other fields of the same promo", () => {
    for (const fresh of [
      moved("vip_overlay", { heading: "Agent heading" }),
      moved("winter-bar", { targeting: { countries: ["FR"] } }),
    ]) {
      const result = reconcileDraftWithBaseline(draft, fresh);
      if (result.status !== "reapplicable") throw new Error("Unexpected conflict");
      expect(result.draft).toMatchObject({ baseVersion: 8, baseDigest: D2 });
      const live = findPromo(fresh.profile, "winter-bar")!;
      const candidate = applyStagedPromos(fresh.profile, result.draft);
      expect(findPromo(candidate, "winter-bar")).toEqual({ ...live, messages: newMessages });
      expect(findPromo(candidate, "vip_overlay")).toEqual(findPromo(fresh.profile, "vip_overlay"));
    }
  });

  it("reports a field changed on both sides and settles it either way", () => {
    const both = draftOf(edited(bar, { messages: newMessages, completedMessage: "Mine" }));
    const fresh = moved("winter-bar", { messages: ["Agent"] });
    expect(reconcileDraftWithBaseline(both, fresh)).toEqual({
      status: "conflict",
      conflicts: [
        {
          domain: "promos",
          key: "winter-bar",
          field: "messages",
          baseValue: bar["messages"],
          liveValue: ["Agent"],
          draftValue: newMessages,
        },
      ],
      // The open conflict keeps the draft value on top of the newer baseline.
      draft: {
        ...draftOf(
          createEdit(
            { ...bar, messages: newMessages, completedMessage: "Mine" },
            findPromo(fresh.profile, "winter-bar")!,
          ),
        ),
        baseVersion: 8,
        baseDigest: D2,
      },
    });
    for (const [choice, messages] of [
      ["draft", newMessages],
      ["live", ["Agent"]],
    ] as const) {
      const result = reconcileDraftWithBaseline(both, fresh, {
        "promos:winter-bar:messages": choice,
      });
      if (result.status !== "reapplicable") throw new Error("Unexpected conflict");
      expect(findPromo(applyStagedPromos(fresh.profile, result.draft), "winter-bar")).toEqual({
        ...bar,
        messages,
        completedMessage: "Mine",
      });
    }
  });

  it("drops edits the store already has, which also settles an unconfirmed apply", () => {
    const result = reconcileDraftWithBaseline(
      draft,
      moved("winter-bar", { messages: newMessages }),
    );
    expect(result).toMatchObject({ status: "reapplicable", draft: { promos: {} } });
    expect(withoutPublished(draft, applyStagedPromos(base.profile, draft))).toBeNull();
    expect(withoutPublished(draft, base.profile)).toEqual(draft);
  });

  it("asks before restoring a removed promo or replacing one created under the same key", () => {
    const removed = { version: 8, digest: D2, profile: { ...profile, promoPlacements: [overlay] } };
    const gone = reconcileDraftWithBaseline(draft, removed);
    expect(gone).toMatchObject({
      status: "conflict",
      conflicts: [{ field: "*", liveValue: null }],
    });
    const restored = reconcileDraftWithBaseline(draft, removed, {
      "promos:winter-bar:*": "draft",
    });
    expect(restored).toMatchObject({ draft: { promos: { "winter-bar": { mode: "create" } } } });

    const mine = { ...overlay, key: "fresh", heading: "Mine" };
    const theirs = { ...overlay, key: "fresh", heading: "Theirs" };
    const created = draftOf(createEdit(mine, null));
    const taken = { ...base, version: 8, digest: D2, profile: { promoPlacements: [theirs] } };
    expect(reconcileDraftWithBaseline(created, taken)).toMatchObject({
      status: "conflict",
      conflicts: [{ key: "fresh", liveValue: theirs, draftValue: mine }],
    });
    expect(reconcileDraftWithBaseline(created, taken, { "promos:fresh:*": "live" })).toMatchObject({
      draft: { promos: {} },
    });
  });

  it("asks again about an amount when its currency changed", () => {
    const amount = draftOf(edited(bar, { freeShippingThresholdCents: 6000 }));
    expect(
      reconcileDraftWithBaseline(amount, moved("winter-bar", { currencyCode: "JPY" })),
    ).toMatchObject({ status: "conflict", conflicts: [{ field: "freeShippingThresholdCents" }] });
  });

  it("keeps the oldest base, so an edit from a stale page is always checked", () => {
    const newer = { version: 9, digest: D3 };
    const later = stageEdit(null, newer, edited(overlay, { heading: "Later" }));
    const both = stageEdit(later, base, edited(bar, { messages: newMessages }));
    expect(both).toMatchObject({ baseVersion: 7, baseDigest: D1 });
    expect(stageEdit(both, newer, edited(overlay, { heading: "Again" }))).toMatchObject({
      baseVersion: 7,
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
const chooseSignup = async (name: string) => {
  const menu = container.querySelector<HTMLElement>('form [aria-label="Sign up by"]')!;
  await act(async () => menu.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (node) => node.textContent === name,
  )!;
  await act(async () => option.click());
};

function enter(label: string, value: string) {
  const field = [...container.querySelectorAll("label")]
    .find((node) => node.textContent?.startsWith(label))!
    .querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      "input, select, textarea",
    )!;
  const select = field instanceof HTMLSelectElement;
  const proto =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : select
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  return act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });
}

const evergreenBar = (startedAtMs?: number) => ({
  ...bar,
  countdown: {
    mode: "evergreen",
    durationSeconds: 3600,
    onExpire: "show_expired_message",
    expiredMessage: "This offer has ended",
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
  },
});
const previewDevices = () =>
  [...container.querySelectorAll<HTMLElement>(".preview-frame")].map((f) => f.dataset.device);

describe("shopper preview", () => {
  const frame = "[data-device=desktop].preview-frame";

  it("uses the same sample order for the threshold choice and the shipping message", async () => {
    await mount(
      <PromoPreview
        entry={{ ...bar, currencyCode: "USD", freeShippingThresholdCents: 12000 }}
        now={NOW}
      />,
    );
    expect(shown()).toContain("Below the threshold, $92.00");
    expect(shown(frame)).toContain("Spend $28.00 more");
  });

  it("interpolates the remaining amount, progress and completed message", async () => {
    await mount(<PromoPreview entry={bar} now={NOW} />);
    expect(shown()).toContain("Show the preview as");
    expect(shown()).toContain("Store theme fonts and colors may differ.");
    expect(shown(frame)).toContain("Spend €40.00 more for free shipping");
    expect(shown(frame)).toContain("02:01:02:03");
    expect(container.querySelector("progress")!.value).toBe(50);
    await enter("Cart subtotal", "empty");
    expect(shown(frame)).toContain("Spend €80.00 more");
    await enter("Cart subtotal", "met");
    expect(shown(frame)).toContain("Shipping is on us");
    expect(container.querySelector("progress")).toBeNull();
    await enter("Countdown state", "expired");
    expect(shown(frame)).toContain("This offer has ended");
    expect(shown(frame)).toContain("Shipping is on us");
    expect(shown(frame)).not.toMatch(/\d\d:\d\d:\d\d:\d\d/);
    await enter("Countdown state", "active");
    await enter("Cart subtotal", "below");
    await enter("Message shown", "2");
    expect(shown(frame)).toContain("Three");
  });

  it.each([
    ["default", {}, false],
    ["hide", { onExpire: "hide" }, false],
    ["message", { onExpire: "show_expired_message", expiredMessage: "Sale ended" }, true],
    ["missing message", { onExpire: "show_expired_message" }, false],
  ] as const)(
    "keeps the announcement when the timer expires (%s)",
    async (_, expiry, showsMessage) => {
      const entry = {
        ...bar,
        ctaHref: "/collections/sale",
        ctaLabel: "Shop the sale",
        rotationSeconds: 10,
        countdown: {
          mode: "fixed",
          endsAtIso: "2026-12-19T00:00:00Z",
          message: "Ends soon",
          ...expiry,
        },
      };
      await mount(<PromoPreview entry={entry} now={NOW} />);
      expect(shown(frame)).toContain("Ends soon");
      expect(shown()).toContain("This countdown has already ended.");
      await enter("Countdown state", "expired");
      expect(shown(frame)).toContain("Spend €40.00 more for free shipping");
      expect(shown(frame)).toContain("Shop the sale");
      expect(shown(frame)).toContain("Rotates every 10s");
      expect(container.querySelector("progress")?.value).toBe(50);
      expect(shown(frame)).not.toMatch(/Ends soon|\d\d:\d\d:\d\d:\d\d/);
      expect(container.querySelector(".preview-timer")?.textContent).toBe(
        showsMessage ? "Sale ended" : undefined,
      );
    },
  );

  it("explains why an excluded visitor or a disabled promo shows nothing", async () => {
    await mount(<PromoPreview entry={bar} now={NOW} />);
    await enter("Visitor", "excluded");
    expect(shown(frame)).toContain("Suppressed by targeting");
    expect(shown(frame)).not.toContain("Spend");
    await mount(<PromoPreview entry={{ ...bar, enabled: false }} now={NOW} />);
    expect(shown(frame)).toContain("Off");
    await enter("Visitor", "eligible");
    expect(shown(frame)).toContain("Spend €40.00");
    expect(shown()).toContain("Shoppers will not see this promo until you enable it.");
  });

  it("reports a saved evergreen countdown that has already run out", async () => {
    const past = evergreenBar(NOW - 7_200_000);
    expect(simulateCountdown(past, "expired", NOW)).toMatchObject({ ended: true, expired: true });
    // The active state still shows a time within the timer's own duration.
    expect(simulateCountdown(past, "active", NOW)).toMatchObject({
      ended: true,
      expired: false,
      remainingMs: 3_600_000,
    });
    expect(simulateCountdown(evergreenBar(NOW - 600_000), "active", NOW)).toMatchObject({
      ended: false,
      remainingMs: 3_000_000,
    });
    expect(simulateCountdown(evergreenBar(), "active", NOW)).toMatchObject({
      ended: false,
      remainingMs: 3_600_000,
    });
    await mount(<PromoPreview entry={past} now={NOW} />);
    expect(shown()).toContain("This countdown has already ended.");
    await mount(<PromoPreview entry={evergreenBar()} now={NOW} />);
    expect(shown()).not.toContain("This countdown has already ended.");
  });

  it("does not move focus back after the next edit begins", async () => {
    const extras = document.createElement("div");
    container.before(extras);
    try {
      await mount(
        <EditorExtrasTarget.Provider value={extras}>
          <PromoPreview entry={bar} now={NOW} />
        </EditorExtrasTarget.Provider>,
      );
      const opener = extras.querySelector("button")!;
      opener.focus();
      await act(async () => opener.click());
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
        frames.push(callback),
      );
      await click("Close");
      const next = button("Phone");
      next.focus();
      for (const callback of frames) callback(0);
      expect(document.activeElement === next).toBe(true);
    } finally {
      extras.remove();
    }
  });

  it("switches devices and applies device targeting to each frame", async () => {
    await mount(<PromoPreview entry={{ ...bar, targeting: { devices: ["mobile"] } }} now={NOW} />);
    expect(previewDevices()).toEqual(["desktop"]);
    expect(shown(frame)).toContain("Suppressed by targeting");
    await click("Phone");
    expect(previewDevices()).toEqual(["mobile"]);
    expect(shown(".preview-frame")).toContain("Spend €40.00");
    await click("Compare devices");
    const comparison = container.querySelector("dialog.device-comparison");
    expect(
      [...comparison!.querySelectorAll<HTMLElement>(".preview-frame")].map(
        (node) => node.dataset["device"],
      ),
    ).toEqual(["desktop", "mobile"]);
    await click("Close");
    expect(previewDevices()).toEqual(["mobile"]);
  });

  it("shows overlay triggers, cooldowns and consent-gated signup inline", async () => {
    const modal = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    await mount(<PromoPreview entry={overlay} now={NOW} />);
    expect(shown(frame)).toContain("VIP");
    expect(shown(frame)).toContain("Join the list");
    expect(shown(frame)).toContain("The coupon appears after signup.");
    expect(shown(frame)).not.toContain("VIP10");
    expect(button("Sign me up").disabled).toBe(true);
    await act(async () => container.querySelector<HTMLInputElement>("[type=checkbox]")!.click());
    expect(button("Sign me up").disabled).toBe(false);
    await enter("Sign up by", "sms");
    expect(shown(frame)).toContain("Phone number");
    await enter("Visitor", "waiting");
    expect(shown(frame)).toContain("Waiting for trigger");
    await enter("Visitor", "triggered");
    await act(async () => button("No thanks").click());
    expect(shown(frame)).toContain("The pop-up stays hidden until the wait is over.");

    const { leadCapture: _lead, frequency: _frequency, ...plain } = overlay;
    await mount(<PromoPreview entry={plain} now={NOW} />);
    expect(shown(frame)).toContain("Suppressed by targeting or excluded path");
    await enter("Visitor", "triggered");
    expect(shown(frame)).toContain("10% off VIP10");
    expect(modal).not.toHaveBeenCalled();
  });
});

const page = (
  over: Partial<Parameters<typeof PromosWorkspace>[0]> = {},
  shell: Partial<Parameters<typeof ConvertShell>[0]> = {},
) => (
  <ConvertShell reportingConfigured workspaceConfigured {...shell}>
    <PromosWorkspace
      source="live"
      version={7}
      digest={D1}
      profile={profile}
      applyEnabled
      tenantId={STORE_A}
      initialNew={false}
      now={NOW}
      {...over}
    />
  </ConvertShell>
);

const planned = (body: string, currentDigest: string): ProfileDiffPlan => ({
  valid: true,
  validationErrors: [],
  hasChanges: true,
  currentDigest,
  desiredDigest: D3,
  summary: { added: 0, updated: 1, removed: 0, unchanged: 0 },
  changes: [
    {
      domain: "promoPlacements",
      key: "winter-bar",
      action: "update",
      fieldChanges: [
        {
          field: "messages",
          before: bar["messages"],
          after: findPromo(JSON.parse(body) as Json, "winter-bar")!["messages"],
        },
      ],
    },
  ],
});

/** A same-origin API whose store can move under the open draft. */
function fakeApi(live: { version: number; digest: string; profile: Json }) {
  const applied: Json[] = [];
  const state = { live, urls: [] as string[], applied };
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    state.urls.push(url);
    if (url.startsWith("/api/config/baseline"))
      return Response.json({ source: "live", applyEnabled: true, shopDomain: null, ...state.live });
    const body = String(init?.body);
    if (url.startsWith("/api/config/plan")) return Response.json(planned(body, state.live.digest));
    const request = JSON.parse(body) as Json;
    if (request["expectedDigest"] !== state.live.digest)
      return Response.json({ error: "Configuration changed." }, { status: 409 });
    applied.push(request);
    return Response.json({
      applied: true,
      noOp: false,
      version: state.live.version + 1,
      digest: D3,
    });
  });
  vi.stubGlobal("fetch", send);
  return state;
}

async function stageMessage(message: string) {
  await mount(page({ initialEditKey: "winter-bar" }));
  await enter("Message", message);
  await click("Save draft");
}

const messageInput = () =>
  [...container.querySelectorAll("form label")]
    .find(
      (label) =>
        label.textContent === "Message" || label.textContent === "Message below the threshold",
    )
    ?.querySelector("input");

/** The change plan in the open review, one [field, before, after] per setting. */
const reviewedChanges = () =>
  [...container.querySelectorAll("dialog .changes > li")].map((line) => [
    line.querySelector("strong")!.textContent,
    ...[...line.querySelectorAll("dl > div")].map((pair, i) => {
      expect(pair.querySelector("dt")!.textContent).toBe(["Before", "After"][i]);
      return pair.querySelector("dd")!.textContent;
    }),
  ]);

const cartValue = (minCents: number) => [{ type: "cart_value", minCents }];

/** Opens the review of a staged edit after the live entry moved. */
async function conflict(entry: Json, mine: Json, live: Json) {
  const from = { ...base, profile: parsed([entry]) as Json };
  const draft = stageEdit(null, from, edited(entry, mine));
  sessionStorage.setItem(draftStorageKey(`live:${STORE_A}`), JSON.stringify(draft));
  fakeApi({ version: 8, digest: D2, profile: parsed([{ ...entry, ...live }]) as Json });
  await mount(page({ profile: parsed([entry]) }));
  await click("Review changes");
  return shown("dialog .conflict-values");
}

describe("promos workspace", () => {
  it("never shows an overlay cart value in a currency the store did not set", async () => {
    const triggers = [{ type: "cart_value", minCents: 5000 }];
    await mount(page({ profile: parsed([{ ...overlay, triggers }]) }));
    const expand = container.querySelector<HTMLButtonElement>(".aui-table__expand button");
    await act(async () => expand?.click());
    expect(shown()).toContain("Triggers · Cart value at least 5,000 minor units");
    expect(shown()).not.toContain("$50.00");
  });

  it("edits bar audience with the same limits and retains other targeting", async () => {
    const api = fakeApi(base);
    await mount(page({ initialEditKey: "winter-bar" }));
    for (const [label, value] of [
      ["Countries", Array(251).fill("US").join(",")],
      ["Hidden on", Array(101).fill("/cart").join(", ")],
    ] as const) {
      await enter(label, value);
      expect(button("Save draft").disabled).toBe(true);
      await enter(label, "");
    }
    await enter("Countries", "USA");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Countries", "gb, ca");
    await enter("Hidden on", "bad");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Hidden on", "/checkout, /cart");
    await click("Save draft");
    await click("Review changes");
    await click("Publish 1 change");
    expect(findPromo(api.applied[0]!["profile"] as Json, "winter-bar")).toEqual({
      ...bar,
      targeting: {
        countries: ["GB", "CA"],
        pathPrefixes: ["/collections"],
        suppressOnPaths: ["/checkout", "/cart"],
      },
    });
  });
  it("saves popup timing, countries and the coupon without replacing consent", async () => {
    const api = fakeApi(base);
    await mount(page({ initialEditKey: "vip_overlay" }));
    const labels = [...container.querySelectorAll("label")].map((label) => label.textContent);
    expect(labels.findIndex((text) => text.startsWith("Hidden on"))).toBeLessThan(
      labels.findIndex((text) => text.startsWith("Countries")),
    );
    expect(labels).toContain("Button label");
    await enter("Scrolled", "");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Seconds on the page", "15");
    await enter("Scrolled", "50");
    await enter("Wait after it is closed", "3 days");
    await enter("Countries", "US, CA");
    await enter("Coupon code", "VIP20");
    await click("Save draft");
    await click("Review changes");
    await click("Publish 1 change");
    expect(findPromo(api.applied[0]!["profile"] as Json, "vip_overlay")).toEqual({
      ...overlay,
      triggers: [
        { type: "scroll_percent", minPercent: 50 },
        { type: "dwell_seconds", minSeconds: 15 },
      ],
      frequency: { cooldownHours: 72 },
      targeting: { countries: ["US", "CA"] },
      incentive: { couponCode: "VIP20", label: "10% off" },
    });
  });

  it("selects signup channels in one menu without dropping consent", async () => {
    await mount(page({ initialEditKey: "vip_overlay" }));
    expect(shown("form")).toContain("Sign up by");
    await chooseSignup("Email, then SMS");
    expect(shown(".preview-frame")).toContain("Step 1 of 2");
    await chooseSignup("SMS");
    expect(shown(".preview-frame")).toContain("Phone number");
    expect(shown(".preview-frame")).toContain("I agree to messages.");
    await chooseSignup("No sign-up");
    expect(shown("form")).not.toContain("Consent text");
    await chooseSignup("Email");
    expect(shown(".preview-frame")).toContain("I agree to messages.");
  });

  it("stages, reviews and publishes an edit without leaving the page", async () => {
    const api = fakeApi(base);
    await mount(page({ initialEditKey: "winter-bar" }));
    expect(container.querySelector(".convert-page")!.hasAttribute("data-focus-mode")).toBe(true);
    expect(container.querySelector('main a[href="/promos"]')).not.toBeNull();
    expect(shown()).toContain(
      "Unchanged advanced settings: experiment key, targeting, currency, 2 extra messages.",
    );
    expect(container.querySelector(".save-bar")).toBeNull();
    expect(shown("form")).toContain("Ends at (UTC)");
    expect(shown(".countdown-columns")).toContain("22 Dec 2026, 01:02");
    expect(shown("form")).toContain("Message when unlocked");
    await enter("Message below the threshold", "Only {remaining} to go");
    expect(shown(".preview-frame")).toContain("Only €40.00 to go");
    await click("Save draft");
    expect(shown(".save-bar")).toContain("1 change not published yet");
    expect(shown(".save-bar")).not.toContain("example.myshopify.com");
    expect(container.querySelector(".convert-page .save-bar")).not.toBeNull();

    await click("Review changes");
    expect(reviewedChanges()).toEqual([
      ["Message 1", "Spend {remaining} more for free shipping", "Only {remaining} to go"],
    ]);
    expect(shown("dialog")).toContain("example.myshopify.com");
    expect(shown("dialog")).toContain("Version 7");
    await click("Publish 1 change");
    expect(api.applied).toHaveLength(1);
    expect(api.applied[0]).toMatchObject({ expectedVersion: 7, expectedDigest: D1 });
    expect(findPromo(api.applied[0]!["profile"] as Json, "winter-bar")).toEqual({
      ...bar,
      messages: ["Only {remaining} to go", "Two", "Three", "Four"],
    });
    // Every call is pinned to the reviewed store.
    for (const url of api.urls) expect(url).toContain(`tenantId=${STORE_A}`);
    expect(container.querySelector("dialog")).toBeNull();
    expect(shown(".save-bar")).toContain("Version 8 is live. 1 change was published.");
    expect(router.refresh).toHaveBeenCalledOnce();
    expect(sessionStorage).toHaveLength(0);
    await click("Dismiss");
    expect(container.querySelector(".save-bar")).toBeNull();
  });

  it("recovers from a 409 when the edits do not overlap", async () => {
    const api = fakeApi(base);
    await stageMessage("Edited");
    await click("Review changes");
    api.live = moved("winter-bar", { targeting: { countries: ["FR"] } });
    await click("Publish 1 change");
    expect(shown("dialog")).toContain(
      "This store changed while you were editing. It is now at version 8. Your edits do not conflict with the latest changes.",
    );
    expect(readStoredDraft(`live:${STORE_A}`)).not.toBeNull();
    await click("Reapply my edits");
    await click("Publish 1 change");
    expect(api.applied[0]).toMatchObject({ expectedVersion: 8, expectedDigest: D2 });
    expect(findPromo(api.applied[0]!["profile"] as Json, "winter-bar")).toEqual({
      ...bar,
      targeting: { countries: ["FR"] },
      messages: newMessages,
    });
  });

  it.each([
    ["Keep my edit", newMessages],
    ["Keep live value", null],
  ])("settles a same-field conflict with %s", async (choice, expected) => {
    const api = fakeApi(moved("winter-bar", { messages: ["Agent"] }));
    await stageMessage("Edited");
    // The plan reveals the drift before anything is applied.
    await click("Review changes");
    expect(shown("dialog")).toMatch(/Live store value ?Agent/);
    expect(shown("dialog")).toMatch(/Your draft value ?Edited, Two, Three, Four/);
    expect(stagedEdits(readStoredDraft(`live:${STORE_A}`))).toHaveLength(1);
    await click(choice);
    if (!expected) {
      expect(shown(".save-bar")).toContain("Nothing left to publish. Version 8 is current.");
      return;
    }
    await click("Publish 1 change");
    expect(findPromo(api.applied[0]!["profile"] as Json, "winter-bar")!["messages"]).toEqual(
      expected,
    );
  });

  describe("amounts in conflicts", () => {
    const { currencyCode: _currency, ...plainBar } = bar;

    it("keeps an overlay cart value in minor units", async () => {
      const values = await conflict(
        { ...overlay, key: "winter-bar", triggers: cartValue(2500) },
        { triggers: cartValue(7500) },
        { triggers: cartValue(5000) },
      );
      expect(values).toMatch(
        /Live store value.*5,000 minor units.*Your draft value.*7,500 minor units/,
      );
      expect(shown("dialog")).not.toContain("$");
    });

    it.each([
      ["the USD default", plainBar, "$50.00", "$75.00"],
      ["its own currency", bar, "€50.00", "€75.00"],
    ])("shows a bar threshold in %s", async (_name, entry, live, mine) => {
      const values = await conflict(
        entry,
        { freeShippingThresholdCents: 7500 },
        { freeShippingThresholdCents: 5000 },
      );
      expect(values).toContain(live);
      expect(values).toContain(mine);
    });
  });

  it("shows every difference when the whole promo conflicts", async () => {
    const replaced = { ...overlay, key: "winter-bar" };
    await stageMessage("Edited");
    fakeApi({
      version: 8,
      digest: D2,
      profile: { ...base.profile, promoPlacements: [replaced] },
    });
    await click("Review changes");
    expect(shown("dialog h3")).toBe("Whole promo");
    const group = (name: string) => shown(`dialog [aria-label="${name} difference"]`);
    expect(group("Promo type")).toBe(
      "Promo typeLive store valuepromo_overlayYour draft valuepromo_bar",
    );
    expect(group("Messages")).toContain("Live store valuenot setYour draft valueEdited, Two");
    const [live, mine] = [...container.querySelectorAll("dialog details.technical pre")].map(
      (node) => JSON.parse(node.textContent!) as Json,
    );
    expect(live).toEqual(replaced);
    expect(mine).toEqual({ ...bar, messages: newMessages });
  });

  it("keeps staged edits in this store across remounts and out of every other store", async () => {
    await stageMessage("Edited");
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(page());
    expect(shown("main")).toContain("Edited");
    expect(shown("main")).toContain("Draft changes");
    expect(shown(".save-bar")).toContain("1 draft change");

    await mount(page({ tenantId: STORE_B }));
    expect(shown("main")).not.toMatch(/Edited|Draft changes/);
    expect(container.querySelector(".save-bar")).toBeNull();
    await mount(page({ source: "sample", tenantId: undefined }));
    expect(container.querySelector(".save-bar")).toBeNull();
    await mount(page());
    expect(shown(".save-bar")).toContain("1 draft change");

    await click("Review changes");
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    await click("Discard all");
    expect(confirm).toHaveBeenCalledWith(
      "Discard all 1 draft change from Promos? This cannot be undone.",
    );
    expect(shown(".save-bar")).toContain("1 draft change");
    await click("Discard all");
    expect(container.querySelector(".save-bar")).toBeNull();
    expect(sessionStorage).toHaveLength(0);
    expect(router.push).toHaveBeenCalledWith("/promos");
  });

  it("never replaces unstaged typing when the server sends a newer version", async () => {
    await mount(page({ initialEditKey: "winter-bar" }));
    await enter("Message", "Half typed");
    const fresh = moved("winter-bar", { messages: ["Agent"] });
    const next = { version: 8, digest: D2, profile: fresh.profile as typeof profile };
    await mount(page({ initialEditKey: "winter-bar", ...next }));
    expect(messageInput()?.value).toBe("Half typed");
    await click("Save draft");
    // The edit started at version 7, so publishing will check it against version 8.
    expect(readStoredDraft(`live:${STORE_A}`)).toMatchObject({ baseVersion: 7 });
    expect(shown(".save-bar")).toContain("The store is now at version 8.");
  });

  it("duplicates into a staged, disabled copy and opens it", async () => {
    await mount(page({}, { initialQueryEmbedded: true }));
    await click("Duplicate winter-bar");
    expect(router.push).toHaveBeenCalledWith("/promos?edit=winter-bar-copy&embedded=1");
    const [edit] = stagedEdits(readStoredDraft(`live:${STORE_A}`));
    expect(edit).toMatchObject({ mode: "create", entry: { enabled: false } });
    expect(edit!.entry).not.toHaveProperty("experimentKey");
    await mount(page({ initialEditKey: "winter-bar-copy" }));
    expect(shown("h1")).toBe("Free shipping over €80");
    expect(button("Save draft").disabled).toBe(true);
    await mount(page());
    // Going back must list the draft, not open it again.
    expect(router.push).toHaveBeenCalledOnce();
    await click("Remove draft of winter-bar-copy");
    expect(container.querySelector(".save-bar")).toBeNull();
  });

  it("copies a stale draft as it was drafted, never with a newer live currency", async () => {
    const draft = draftOf(edited(bar, { freeShippingThresholdCents: 6000 }));
    sessionStorage.setItem(draftStorageKey(`live:${STORE_A}`), JSON.stringify(draft));
    const live = moved("winter-bar", { currencyCode: "JPY", freeShippingThresholdCents: 7000 });
    await mount(page({ ...live, profile: live.profile as unknown as typeof profile }));
    await click("Duplicate winter-bar");
    const copy = stagedEdits(readStoredDraft(`live:${STORE_A}`)).at(-1)!;
    expect(copy.entry).toMatchObject({
      key: "winter-bar-copy",
      currencyCode: "EUR",
      freeShippingThresholdCents: 6000,
    });
  });

  it("shows the visitor window limit while keeping the last valid preview", async () => {
    await mount(page({ initialNew: true }));
    expect(shown()).toContain("Cancel");
    const timer = container.querySelector<HTMLElement>('form [aria-label="Countdown"]');
    expect(timer).not.toBeNull();
    await act(async () => timer!.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((b) => b.textContent === "Visitor window")!
        .click(),
    );
    expect(container.querySelectorAll('form [aria-label="Countdown"]')).toHaveLength(1);
    expect(container.querySelector('form [aria-label="Visitor countdown"]')).not.toBeNull();
    expect(shown()).toContain("Duration (hours)");
    await enter("Duration (hours)", "200");
    expect(shown(".countdown-columns")).not.toContain("Enter a duration.");
    expect(shown("form")).toContain("168 hours");
    expect(shown(".preview-stack")).toContain("last valid preview");
    expect(button("Save draft").disabled).toBe(true);
  });

  it("creates a promo and refuses a key that is taken", async () => {
    await mount(page({ initialNew: true }));
    expect(shown("h1")).toBe("New promo");
    await enter("Placement key", "winter-bar");
    expect(shown()).toContain("Key winter-bar already exists. Choose another key.");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Placement key", "spring-bar");
    await click("Save draft");
    expect(router.replace).toHaveBeenCalledWith("/promos?edit=spring-bar");
    expect(stagedEdits(readStoredDraft(`live:${STORE_A}`))[0]).toMatchObject({
      key: "spring-bar",
      baseEntry: null,
    });
  });

  it("explains an unknown key and links back", async () => {
    await mount(page({ initialEditKey: "nope" }));
    expect(shown("main")).toContain("This promo may have been removed or renamed.");
    expect(container.querySelector('.warning a[href="/promos"]')).not.toBeNull();
  });

  it("keeps apply off in preview and says why", async () => {
    fakeApi(base);
    await mount(
      page({
        source: "sample",
        tenantId: undefined,
        applyEnabled: false,
        initialEditKey: "winter-bar",
      }),
    );
    await enter("Message", "Edited");
    await click("Save draft");
    await click("Review changes");
    expect(button("Publish 1 change").disabled).toBe(true);
    expect(shown("dialog")).toContain("Publish is unavailable in preview.");
  });

  it("keeps the draft and offers a retry when Convert is unreachable", async () => {
    await stageMessage("Edited");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline")));
    await click("Review changes");
    expect(shown("dialog")).toContain("Your edits are still saved in this tab.");
    fakeApi(base);
    await click("Try again");
    expect(button("Publish 1 change").disabled).toBe(false);
  });
});

const blockStorage = () => {
  throw new DOMException("blocked", "SecurityError");
};

describe("draft storage", () => {
  const draft = draftOf(edited(bar, { messages: newMessages }));

  it("scopes drafts to the verified tenant, never to a shared key", () => {
    const shop = { source: "live", shopDomain: "a.example.com" } as const;
    expect(draftScope({ ...shop, tenantId: STORE_A })).toBe(`live:${STORE_A}`);
    expect(draftScope(shop)).toBe("live:a.example.com");
    expect(draftScope({ source: "live" })).toBeNull();
    expect(draftScope({ source: "sample", shopDomain: "a.example.com" })).toBe("sample");
    expect(draftStorageKey("sample")).toBe("archway-convert:draft:v1:sample");
  });

  it("rejects stored data that is not a draft", () => {
    expect(parseDraft(JSON.stringify(draft))).toEqual(draft);
    const [edit] = stagedEdits(draft);
    const withEdit = (change: Json) => ({
      ...draft,
      promos: { "winter-bar": { ...edit, ...change } },
    });
    for (const bad of [
      "{",
      "null",
      "[]",
      JSON.stringify({ ...draft, baseDigest: "x" }),
      JSON.stringify({ ...draft, baseVersion: -1 }),
      JSON.stringify({ ...draft, promos: [edit] }),
      JSON.stringify({ ...draft, promos: {} }),
      JSON.stringify(withEdit({ key: "other" })),
      JSON.stringify(withEdit({ entry: { ...bar, key: "other" } })),
      JSON.stringify(withEdit({ mode: "create" })),
      JSON.stringify(withEdit({ baseEntry: null })),
    ])
      expect(parseDraft(bad), bad).toBeNull();
  });

  const { messages: _messages, ...noMessages } = bar;
  const { triggers: _triggers, ...noTriggers } = overlay;
  const { enabled: _enabled, ...noEnabled } = bar;
  const evergreen = { mode: "evergreen", durationSeconds: 60 };
  it.each<[string, Json]>([
    ["a bar without messages", noMessages],
    ["a bar with no messages", { ...bar, messages: [] }],
    ["a bar with an empty message", { ...bar, messages: ["One", ""] }],
    ["a bar without enabled", noEnabled],
    ["a null countdown", { ...bar, countdown: null }],
    ["an unknown countdown mode", { ...bar, countdown: { mode: "other" } }],
    ["a fixed countdown without an end", { ...bar, countdown: { mode: "fixed" } }],
    ["a countdown of zero", { ...bar, countdown: { ...evergreen, durationSeconds: 0 } }],
    ["a text amount", { ...bar, freeShippingThresholdCents: "8000" }],
    ["an unknown currency", { ...bar, currencyCode: "euro" }],
    ["text targeting", { ...bar, targeting: { countries: "DE" } }],
    ["an overlay without triggers", noTriggers],
    ["an overlay with no triggers", { ...overlay, triggers: [] }],
    ["a null trigger", { ...overlay, triggers: [null] }],
    ["an unknown trigger", { ...overlay, triggers: [{ type: "other" }] }],
    ["an empty heading", { ...overlay, heading: "" }],
    ["lead capture without channels", { ...overlay, leadCapture: {} }],
    ["countries that only look like a list", { ...bar, targeting: { countries: { length: 1 } } }],
    ["a trigger without its amount", { ...overlay, triggers: [{ type: "scroll_percent" }] }],
    [
      "a trigger amount out of range",
      { ...overlay, triggers: [{ type: "scroll_percent", minPercent: 101 }] },
    ],
    ["lead capture without consent", { ...overlay, leadCapture: { channels: ["email"] } }],
    ["a negative threshold", { ...bar, freeShippingThresholdCents: -1 }],
    ["an unknown setting", { ...bar, extra: true }],
  ])("ignores a stored draft with %s", async (_name, broken) => {
    const key = broken["key"] as string;
    const good = key === "winter-bar" ? bar : overlay;
    const stored = (entry: Json, baseEntry: Json | null) =>
      JSON.stringify({
        baseVersion: 7,
        baseDigest: D1,
        promos: { [key]: { mode: baseEntry ? "edit" : "create", key, entry, baseEntry } },
      });
    expect(parseDraft(stored({ ...good, enabled: false }, good))).not.toBeNull();
    expect(parseDraft(stored(good, broken))).toBeNull();
    for (const baseEntry of [good, null]) {
      expect(parseDraft(stored(broken, baseEntry))).toBeNull();
      sessionStorage.setItem(draftStorageKey(`live:${STORE_A}`), stored(broken, baseEntry));
      await mount(page());
      expect(shown("main")).toContain("Join the list");
      expect(shown("main")).not.toContain("Draft changes");
      await act(async () => root.unmount());
      root = createRoot(container);
    }
  });

  it("still works in this tab when storage is blocked", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem: blockStorage,
      setItem: blockStorage,
      removeItem: blockStorage,
    });
    await stageMessage("Edited");
    expect(shown(".save-bar")).toContain("1 change not published yet");
    expect(container.textContent).toContain(
      "This browser could not save the draft. Keep this tab open to retain it.",
    );
    await mount(page({ tenantId: STORE_B }));
    expect(container.textContent).not.toContain("This browser could not save the draft.");
    expect(container.querySelector(".save-bar")).toBeNull();
    await mount(page());
    expect(shown(".save-bar")).toContain("1 draft change");
  });
});

const open = async (stage: () => unknown = () => stageMessage("Edited")) => {
  await stage();
  const digest = "a".repeat(64);
  const plan = planned(JSON.stringify(profile), digest);
  await mount(
    <ConvertShell reportingConfigured workspaceConfigured>
      <Editor
        initialProfile={JSON.stringify(profile)}
        baselinePlan={{ ...plan, hasChanges: false, changes: [] }}
        currentVersion={7}
        currentDigest={D1}
        applyEnabled
        workspace={{ ...base, source: "live", applyEnabled: true, tenantId: STORE_A }}
        initialView="source"
      />
    </ConvertShell>,
  );
  fakeApi(base);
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

/** Plans like the server does, so Publish is enabled only when something really changed. */
const planForReal = () => {
  const applied: Json[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Json;
      if (String(input).startsWith("/api/config/plan")) {
        const plan = review(body, profile);
        return plan.valid
          ? Response.json(plan)
          : Response.json({ error: "Check the profile." }, { status: 422 });
      }
      applied.push(body["profile"] as Json);
      return Response.json({ applied: true, noOp: false, version: 8, digest: D3 });
    }),
  );
  return applied;
};
/** Waits out the planning timer. */
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const load = async () => {
  await click("Load draft changes");
  await settle();
  expect(button("Publish").disabled).toBe(false);
};

const renamed = (from: string) =>
  source().value.replace(`"key": "${from}"`, '"key": "renamed-bar"');
const expectBlocked = async (applied: readonly Json[]) => {
  expect(button("Publish").disabled).toBe(true);
  // A fresh plan is valid and has changes, but it still holds the discarded ones.
  await click("Review changes");
  await settle();
  expect(shown()).toContain("Publish is off until the discarded promo changes are removed.");
  expect(button("Publish").disabled).toBe(true);
  // Past the disabled attribute, to reach the guard inside the handler.
  const props = Object.entries(button("Publish")).find(([name]) => name.startsWith("__reactProps"));
  await act(async () => (props![1] as { onClick(): Promise<void> }).onClick());
  expect(applied).toEqual([]);
};

describe("configuration handoff", () => {
  it("refuses to overwrite malformed Source JSON", async () => {
    await open();
    expect(shown()).toContain("You have 1 draft change from Promos.");
    expect(container.querySelector(".save-bar")).toBeNull();
    await type('{ "promoPlacements": [');
    await click("Load draft changes");
    expect(source().value).toBe('{ "promoPlacements": [');
    expect(shown('[role="alert"]')).toContain("Source JSON has a syntax error.");
    expect(readStoredDraft(`live:${STORE_A}`)).not.toBeNull();
  });

  it("refuses to overwrite a promoPlacements value that is not a list", async () => {
    await open();
    const manual = '{"promoPlacements":{"manual":true}}';
    await type(manual);
    await click("Load draft changes");
    expect(source().value).toBe(manual);
    expect(shown('[role="alert"]')).toBe(
      "Fix promoPlacements in convert-profile.json (expected a list) before loading draft changes.",
    );
    expect(readStoredDraft(`live:${STORE_A}`)).not.toBeNull();
  });

  it("removes loaded promo changes on Discard and turns Apply off", async () => {
    await open();
    planForReal();
    const before = source().value;
    await load();
    act(() => button("Discard all").click());
    expect(source().value).toBe(before);
    expect(button("Publish").disabled).toBe(true);
    await settle();
    expect(shown()).toContain("Your store settings are up to date.");
    expect(button("Publish").disabled).toBe(true);
    expect(shown()).not.toContain("You have 1 draft change");
    expect(sessionStorage).toHaveLength(0);
  });

  it.each(["before", "after"])("keeps manual edits made %s loading on Discard", async (when) => {
    await open();
    const applied = planForReal();
    const dropPages = () =>
      type(JSON.stringify({ ...(JSON.parse(source().value) as Json), landingPages: [] }));
    if (when === "before") await dropPages();
    await load();
    if (when === "after") {
      await dropPages();
      await click("Review changes");
      await settle();
      expect(button("Publish").disabled).toBe(false);
    }
    act(() => button("Discard all").click());
    // Checked before the new plan can arrive: the reviewed one is gone.
    expect(button("Publish").disabled).toBe(true);
    const manual = { ...(JSON.parse(JSON.stringify(profile)) as Json), landingPages: [] };
    expect(JSON.parse(source().value)).toEqual(manual);
    await settle();
    expect(shown()).toMatch(/0 added.+0 updated.+1 removed/);
    await click("Publish");
    expect(applied).toEqual([manual]);
  });

  it.each([
    ["a syntax error", '{ "promoPlacements": ['],
    ["promoPlacements that is not a list", '{"promoPlacements":{"manual":true}}'],
  ])("turns Apply off when Discard meets %s, then finishes once fixed", async (_name, broken) => {
    await open();
    planForReal();
    await load();
    const loaded = source().value;
    await type(broken);
    await click("Discard all");
    expect(source().value).toBe(broken);
    expect(button("Publish").disabled).toBe(true);
    expect(shown('[role="alert"]')).toContain("still in Source JSON");
    expect(shown()).toContain("Fix Source JSON, then review changes again.");
    expect(sessionStorage).toHaveLength(0);

    await type(loaded + "\n");
    await click("Discard all");
    await settle();
    expect(JSON.parse(source().value)).toEqual(JSON.parse(JSON.stringify(profile)));
    expect(shown()).toContain("Your store settings are up to date.");
    expect(container.querySelector(".staged-banner")).toBeNull();
  });

  it("keeps Apply off after a stuck Discard until the discarded changes are removed", async () => {
    await open();
    const applied = planForReal();
    await load();
    const loaded = source().value;
    await type(loaded.slice(0, -1));
    await click("Discard all");
    expect(shown('[role="alert"]')).toContain("Publish stays off until they are removed.");

    // The fixed text still holds the discarded edit, and its plan is valid and has changes.
    await type(loaded);
    await click("Review changes");
    await settle();
    expect(shown()).toMatch(/0 added.+1 updated.+0 removed/);
    expect(shown()).toContain("Publish is off until the discarded promo changes are removed.");
    expect(button("Publish").disabled).toBe(true);
    await click("Publish");
    // Past the disabled attribute, to reach the guard inside the handler.
    const props = Object.entries(button("Publish")).find(([name]) =>
      name.startsWith("__reactProps"),
    );
    await act(async () => (props![1] as { onClick(): Promise<void> }).onClick());
    expect(applied).toEqual([]);

    await click("Discard all");
    await settle();
    expect(JSON.parse(source().value)).toEqual(JSON.parse(JSON.stringify(profile)));
    expect(container.querySelector(".staged-banner")).toBeNull();

    // Finishing Discard unblocks Apply for other changes.
    await type(JSON.stringify({ ...(JSON.parse(source().value) as Json), landingPages: [] }));
    await click("Review changes");
    await settle();
    await click("Publish");
    expect(applied).toHaveLength(1);
    expect(findPromo(applied[0]!, "winter-bar")).toEqual(bar);
  });

  it.each([
    ["edit", "winter-bar", edited(bar, { messages: ["Edited"] })],
    ["create", "fresh-bar", createEdit({ ...bar, key: "fresh-bar" }, null)],
  ])("keeps Apply off when a loaded %s was renamed before Discard", async (_mode, key, edit) => {
    const store = () =>
      sessionStorage.setItem(
        `archway-convert:draft:v1:live:${STORE_A}`,
        JSON.stringify(draftOf(edit)),
      );
    await open(store);
    const applied = planForReal();
    const before = source().value;
    await load();
    const loaded = source().value;
    await type(renamed(key));
    const text = source().value;
    expect(text).not.toBe(loaded);
    await click("Review changes");
    await settle();
    expect(button("Publish").disabled).toBe(false);
    await click("Discard all");
    expect(source().value).toBe(text);
    expect(shown('[role="alert"]')).toContain(`Source JSON no longer has promo ${key}.`);
    await expectBlocked(applied);

    // Discard again finishes once the key is back.
    await type(loaded + "\n");
    await click("Discard all");
    await settle();
    expect(JSON.parse(source().value)).toEqual(JSON.parse(JSON.stringify(profile)));
    expect(container.querySelector(".staged-banner")).toBeNull();

    // So does going back to the text from before loading.
    await act(async () => root.unmount());
    root = createRoot(container);
    await open(store);
    planForReal();
    await load();
    await type(renamed(key));
    await click("Discard all");
    await click("Restore Source JSON to before load");
    await settle();
    expect(source().value).toBe(before);
    expect(shown()).toContain("Your store settings are up to date.");
    expect(container.querySelector(".staged-banner")).toBeNull();
  });

  it("keeps Apply off when two promos use the staged key", async () => {
    await open();
    const applied = planForReal();
    await load();
    const loaded = JSON.parse(source().value) as Json;
    const promos = loaded["promoPlacements"] as Json[];
    await type(JSON.stringify({ ...loaded, promoPlacements: [...promos, bar] }));
    await click("Discard all");
    expect(shown('[role="alert"]')).toContain("Source JSON has 2 entries for promo winter-bar.");
    expect(button("Publish").disabled).toBe(true);
    expect(applied).toEqual([]);
  });

  it("never undoes changes that were already published", async () => {
    await open();
    const applied = planForReal();
    await load();
    // Changed again after loading, so the staged edit does not match what gets published.
    const published = source().value.replace('"Edited"', '"Typed later"');
    await type(published);
    await click("Review changes");
    await settle();
    await click("Publish");
    expect(findPromo(applied[0]!, "winter-bar")!["messages"]).toContain("Typed later");
    expect(shown()).toContain("You have 1 draft change from Promos.");
    await click("Discard all");
    expect(source().value).toBe(published);
    expect(container.querySelector(".staged-banner")).toBeNull();
  });

  it("merges staged edits into valid Source JSON and keeps manual edits", async () => {
    await open();
    const manual = { ...profile, landingPages: [] } as Json;
    await type(JSON.stringify(manual));
    await click("Load draft changes");
    const loaded = JSON.parse(source().value) as Json;
    expect(loaded["landingPages"]).toEqual([]);
    expect(findPromo(loaded, "winter-bar")!["messages"]).toEqual(newMessages);
  });

  it("does not replace a manual edit of the same setting", async () => {
    await open();
    const manual = JSON.stringify(moved("winter-bar", { messages: ["Typed here"] }).profile);
    await type(manual);
    await click("Load draft changes");
    expect(source().value).toBe(manual);
    expect(shown('[role="alert"]')).toContain("different values for the same settings");
  });

  it("discards staged edits from the banner", async () => {
    await open();
    await click("Discard all");
    expect(shown()).not.toContain("You have 1 draft change");
    expect(sessionStorage).toHaveLength(0);
  });
});
it("binds a shipping bar to a selected experiment and can clear just that binding", () => {
  const before = promoFormFromEntry(bar);
  expect(buildPromoEntry(bar, { ...before, experimentKey: "winter" })).toEqual({
    ok: true,
    entry: { ...bar, experimentKey: "winter" },
  });
  const { experimentKey: _, ...rest } = bar;
  expect(buildPromoEntry(bar, { ...before, experimentKey: "" })).toEqual({ ok: true, entry: rest });
});

it("names the store zone once and matches the list day in the editor", async () => {
  const timeZone = "America/Chicago";
  await mount(page({ timeZone }));
  expect(shown()).toContain("21 Dec");
  expect(shown().split(timeZone)).toHaveLength(2);
  await mount(page({ timeZone, initialEditKey: "winter-bar" }));
  expect(shown("form")).toContain("Ends at (America/Chicago)");
  expect(
    container.querySelector<HTMLInputElement>('input[placeholder="YYYY-MM-DD HH:mm"]')?.value,
  ).toBe("21 Dec 2026, 19:02");
});

it("keeps unsaved text while switching between promo views", async () => {
  await mount(page({ initialEditKey: "winter-bar" }));
  await enter("Message", "Half typed");
  await click("Promos");
  expect(container.textContent).toContain("Unsaved edits are still open in");
  await click("Back to promo");
  expect(messageInput()?.value).toBe("Half typed");
  expect(button("Save draft").disabled).toBe(false);
});
