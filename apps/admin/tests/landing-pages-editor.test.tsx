// @vitest-environment happy-dom
import "./form-controls";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRAND_KIT_SCHEMA_VERSION,
  DEFAULT_BRAND_KIT,
  LandingPageSchema,
  parseConvertProfile,
} from "@archwayai/convert-config/schema";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/landing-pages",
  useRouter: () => router,
}));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import Editor from "../src/app/config/editor";
import {
  buildLandingPageEntry,
  duplicateLandingPage,
  landingPageAdvancedSettings,
  landingPageDefaults,
  landingPageFormFromEntry,
  uniqueSlug,
  type LandingPageForm,
} from "../src/app/config/landing-page-builder";
import type { Json } from "../src/app/config/promo-builder";
import {
  applyStagedDraft,
  createEdit,
  draftStorageKey,
  findBlock,
  findExperiment,
  findLandingPage,
  findPromo,
  findRuleset,
  findSurvey,
  readStoredDraft,
  reconcileDraftWithBaseline,
  stageDomainEdit,
  stagedDomainEdits,
  type DraftDomain,
  type WorkspaceDraft,
} from "../src/app/draft-store";
import { LandingPagePreview } from "../src/app/landing-pages/landing-page-preview";
import { LandingPagesWorkspace } from "../src/app/landing-pages/landing-pages-workspace";
import Landing from "../src/app/landing-pages/page";
import { ConvertShell } from "../src/app/shell";
import { review } from "../src/plan";
import { sample } from "../src/sample";

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);
const D3 = "3".repeat(64);
const STORE = "2addbd77-1599-4bd3-953b-24a2e136b818";
const SCOPE = `live:${STORE}`;

const attributeBinding = { mode: "inherit_from_cart", requiredKeys: ["Size"] };
const flowBindings = { teapot: { configuratorFlowKey: "engrave" } };
const full: Json = {
  key: "studio",
  slug: "studio-collection",
  title: "The studio collection",
  cmsDocumentRef: "cms://collections/studio",
  mdxBlocksRef: "studio/tableware",
  enabled: true,
  rulesetKey: "pairings",
  experimentKey: "studio-edit",
  attributeBinding,
  flowBindings,
  offerBindings: [
    {
      slotKey: "featured",
      variantId: "gid://shopify/ProductVariant/42",
      badge: "New",
      sellingPlanId: "plan-1",
      customAttributes: [{ key: "Gift", value: "Yes" }],
      attributeBinding,
      flowBindings,
    },
    { slotKey: "accessories", variantId: "coaster-set" },
  ],
  targeting: { utmSources: ["newsletter"], countries: ["US", "CA"], customerTags: ["vip"] },
};
const parsed = parseConvertProfile({
  ...sample,
  landingPages: [
    full,
    { key: "gifts", slug: "gifts", title: "Gifts", cmsDocumentRef: "collections/gifts" },
  ],
});
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
const profile = parsed.value;
const base = { version: 7, digest: D1, profile: profile as Json };
const saved = findLandingPage(base.profile, "studio")!;
const moved = (change: Json) => ({
  version: 8,
  digest: D2,
  profile: {
    ...base.profile,
    landingPages: [{ ...saved, ...change }, findLandingPage(base.profile, "gifts")],
  } as Json,
});

const form = landingPageFormFromEntry(saved);
function built(change: Partial<LandingPageForm>, existing: Json | null = saved): Json {
  const from = existing ? landingPageFormFromEntry(existing) : landingPageDefaults;
  const result = buildLandingPageEntry(existing ?? undefined, { ...from, ...change });
  if (!result.ok) throw new Error(result.message);
  expect(LandingPageSchema.safeParse(result.entry).error).toBeUndefined();
  expect(typeof result.entry["enabled"]).toBe("boolean");
  return result.entry;
}
const refused = (change: Partial<LandingPageForm>) => {
  const result = buildLandingPageEntry(saved, { ...form, ...change });
  return result.ok ? "accepted" : result.message;
};
const slot = { slotKey: "featured", variantId: "mug", badge: "" };

describe("landing page entries", () => {
  it("opens and saves without inventing a change", () => {
    expect(built({})).toEqual(saved);
    const sparse = { key: "a", slug: "a", title: "A", cmsDocumentRef: "a", enabled: false };
    expect(built({}, sparse)).toEqual(sparse);
    expect(built({ title: "B" }, sparse)).toEqual({ ...sparse, title: "B" });
    const { enabled: _enabled, ...unset } = sparse;
    expect(built({}, unset)).toEqual(sparse);
  });

  it("creates a draft page, with or without offer slots", () => {
    expect(built({ offerBindings: [slot], countries: "us, ca" }, null)).toEqual({
      key: "new-landing-page",
      enabled: false,
      title: "New collection",
      slug: "new-collection",
      cmsDocumentRef: "collections/new-collection",
      offerBindings: [{ slotKey: "featured", variantId: "mug" }],
      targeting: { countries: ["US", "CA"] },
    });
    expect(built({ offerBindings: [] }, null)["offerBindings"]).toEqual([]);
  });

  it("keeps hidden settings on the page and on each slot, even when a slot is renamed", () => {
    const [featured, accessories] = form.offerBindings;
    const [savedFeatured, savedAccessories] = saved["offerBindings"] as Json[];
    expect(
      built({
        title: "Edited",
        offerBindings: [{ ...featured!, slotKey: "hero", badge: "" }, accessories!],
      }),
    ).toEqual({
      ...saved,
      title: "Edited",
      offerBindings: [
        Object.fromEntries(
          Object.entries({ ...savedFeatured, slotKey: "hero" }).filter(
            ([name]) => name !== "badge",
          ),
        ),
        savedAccessories,
      ],
    });
    // A new slot does not take over the selling plan of the one it replaces.
    expect(built({ offerBindings: [slot] })["offerBindings"]).toEqual([
      { slotKey: "featured", variantId: "mug" },
    ]);
    expect(landingPageAdvancedSettings(saved)).toEqual([
      "line attribute rules",
      "configurator links",
      "selling plan for slot featured",
      "custom line attributes for slot featured",
      "line attribute rules for slot featured",
      "configurator links for slot featured",
    ]);
    expect(landingPageAdvancedSettings(sample.landingPages[0] as unknown as Json)).toEqual([]);
  });

  it("explains what is wrong in plain words", () => {
    for (const slug of ["", "Studio", "a--b", "-a", "a/b", "a".repeat(129)])
      expect(refused({ slug })).toContain("Use a page path of lowercase letters");
    for (const countries of ["USA", "US, 1A"])
      expect(refused({ countries })).toBe("Use 2-letter country codes such as US, CA.");
    for (const cmsDocumentRef of ["", "../secret", "https://example.com/a"])
      expect(refused({ cmsDocumentRef })).toContain("Enter the CMS document as a path");
    expect(refused({ mdxBlocksRef: "a b" })).toContain("Enter the MDX blocks as a path");
    expect(refused({ offerBindings: [slot, slot] })).toBe(
      "Offer slot featured is listed twice. Give each slot its own key.",
    );
    expect(refused({ offerBindings: [{ ...slot, slotKey: "Bad key" }] })).toContain("slot keys");
    expect(refused({ offerBindings: [{ ...slot, variantId: " " }] })).toContain("variant ID");
    expect(refused({ offerBindings: [{ ...slot, badge: "x".repeat(61) }] })).toContain(
      "60 characters",
    );
    expect(refused({ title: " " })).toBe("Enter a title.");
    expect(refused({ key: "Bad key" })).toContain("lowercase letters");
  });

  it("never splits saved targeting values that contain commas", () => {
    const targeting = { utmCampaigns: ["winter,2026"], utmSources: ["newsletter"] };
    const page = { ...saved, targeting };
    const { utmCampaigns } = landingPageFormFromEntry(page);
    expect(built({ title: "New" }, page)["targeting"]).toEqual(targeting);
    expect(
      built({ utmSources: "newsletter, social", utmCampaigns: `${utmCampaigns}, spring` }, page)[
        "targeting"
      ],
    ).toEqual({ ...targeting, utmSources: ["newsletter", "social"] });
    expect(built({ utmCampaigns: "" }, page)["targeting"]).toEqual(targeting);
    expect(landingPageAdvancedSettings(page)).toContain("UTM campaigns with commas");
    expect(landingPageAdvancedSettings(page)).not.toContain("UTM sources with commas");
  });

  it("clears settings that are left blank", () => {
    const entry = built({
      utmSources: "",
      countries: "",
      customerTags: "",
      experimentKey: "",
      rulesetKey: "",
      mdxBlocksRef: "",
    });
    expect(entry["targeting"]).toEqual({});
    for (const name of ["experimentKey", "rulesetKey", "mdxBlocksRef"])
      expect(entry).not.toHaveProperty(name);
  });

  it("duplicates into a draft with its own key and path, outside any split test", () => {
    const copy = duplicateLandingPage(
      saved,
      ["studio", "studio-copy"],
      ["studio-collection", "studio-collection-copy"],
    );
    const { experimentKey: _experiment, ...rest } = saved;
    expect(copy).toEqual({
      ...rest,
      key: "studio-copy-2",
      slug: "studio-collection-copy-2",
      enabled: false,
    });
    const long = `${"a".repeat(122)}-bcdef`;
    const cut = duplicateLandingPage({ ...saved, slug: long }, [], []);
    expect(LandingPageSchema.safeParse(cut).success).toBe(true);
    const edge = `${"a".repeat(125)}-b`;
    expect(uniqueSlug(edge, [edge])).toBe(`${"a".repeat(125)}-2`);
  });

  it("preserves existing brandKit, builds custom tokens, resets to auto_theme, and reports logo assets", () => {
    const legacyKit = {
      schemaVersion: BRAND_KIT_SCHEMA_VERSION,
      colors: {
        bg: "#fafaf9",
        surface: "#f5f5f4",
        fg: "#1c1917",
        mutedFg: "#57534e",
        accent: "#0f766e",
        accentFg: "#ffffff",
        border: "#e7e5e4",
      },
      typography: {
        displayFont: "Instrument Sans, sans-serif",
        bodyFont: "Inter, sans-serif",
        scale: "editorial",
      },
      shape: {
        radiusCardPx: 14,
        radiusButtonPx: 999,
        density: "airy",
      },
      assets: {
        logoUrl: "https://cdn.example.com/logo.svg",
      },
    };
    const withKit = { ...saved, brandKit: legacyKit };
    // Untouched edit keeps the exact saved brandKit (including omitted `mode` and `assets`)
    expect(built({}, withKit)).toEqual(withKit);
    expect(landingPageAdvancedSettings(withKit)).toContain("brand kit logos");

    // Editing a Brand Kit field saves mode: "custom" and preserves logo assets
    const updated = built({ brandAccent: "#1d4ed8", brandRadiusCardPx: "16" }, withKit);
    expect(updated["brandKit"]).toEqual({
      ...legacyKit,
      mode: "custom",
      colors: { ...legacyKit.colors, accent: "#1d4ed8" },
      shape: { ...legacyKit.shape, radiusCardPx: 16 },
    });

    // Switching back to auto_theme clears brandKit so the page defaults to store theme CSS
    const reset = built({ brandKitMode: "auto_theme" }, withKit);
    expect(reset).not.toHaveProperty("brandKit");

    // Creating a custom Brand Kit from an auto page validates colors, fonts, and radii
    const customCreated = built({ brandKitMode: "custom", brandAccent: "#0f766e" });
    expect(customCreated["brandKit"]).toEqual({
      ...DEFAULT_BRAND_KIT,
      mode: "custom",
      colors: { ...DEFAULT_BRAND_KIT.colors, accent: "#0f766e" },
    });
    expect(refused({ brandKitMode: "custom", brandBg: "not-a-hex" })).toContain("hex color");
    expect(
      refused({ brandKitMode: "custom", brandDisplayFont: "url(https://evil.example)" }),
    ).toContain("safe display font");
    expect(refused({ brandKitMode: "custom", brandRadiusCardPx: "40" })).toContain("0 to 32");

    // Failing WCAG 2.1 AA contrast blocks saving a custom Brand Kit
    const lowContrastMessage = refused({ brandKitMode: "custom", brandAccent: "#fde68a" });
    expect(lowContrastMessage).toContain("WCAG 2.1 AA contrast");
    expect(lowContrastMessage).toContain("accentFg/accent");

    // Legacy stored brandKit with mode: "auto_theme" is stripped on save so illegal state cannot persist
    const legacyAuto = { ...saved, brandKit: { ...legacyKit, mode: "auto_theme" } };
    expect(built({}, legacyAuto)).not.toHaveProperty("brandKit");
  });
});

const edits: Readonly<Record<DraftDomain, readonly [Json, Json]>> = (() => {
  const promo = findPromo(base.profile, "tableware-restock")!;
  const survey = findSurvey(base.profile, "discovery")!;
  const block = findBlock(base.profile, "care")!;
  const ruleset = findRuleset(base.profile, "pairings")!;
  const experiment = findExperiment(base.profile, "checkout-pair")!;
  return {
    promos: [{ ...promo, heading: "Edited promo" }, promo],
    surveys: [{ ...survey, prompt: "Edited survey?" }, survey],
    blocks: [{ ...block, title: "Edited block" }, block],
    landingPages: [{ ...saved, title: "Edited page" }, saved],
    rulesets: [{ ...ruleset, name: "Edited ruleset" }, ruleset],
    experiments: [{ ...experiment, name: "Edited experiment" }, experiment],
  };
})();
const draftOf = (...domains: DraftDomain[]) =>
  domains.reduce<WorkspaceDraft | null>(
    (draft, domain) => stageDomainEdit(draft, domain, base, createEdit(...edits[domain])),
    null,
  )!;

const gifts = findLandingPage(base.profile, "gifts")!;
const flash: Json = { ...gifts, key: "flash", slug: "promo", title: "Flash sale" };
const withFlash = {
  version: 8,
  digest: D2,
  profile: { ...base.profile, landingPages: [saved, gifts, flash] } as Json,
};
const staged = (...changes: [Json, Json | null][]) =>
  changes.reduce<WorkspaceDraft | null>(
    (draft, [entry, before]) =>
      stageDomainEdit(draft, "landingPages", base, createEdit(entry, before)),
    null,
  )!;

const slugId = (key: string) => `landingPages:${key}:slug`;

describe("page paths taken by another landing page", () => {
  const fresh = { ...gifts, key: "fresh", slug: "promo", title: "Fresh" };

  it("asks about a new page, and only taking it back settles it", () => {
    const draft = staged([fresh, null]);
    const collision = {
      status: "conflict",
      conflicts: [
        {
          domain: "landingPages",
          key: "fresh",
          field: "slug",
          draftValue: "promo",
          collidingKey: "flash",
        },
      ],
    };
    expect(reconcileDraftWithBaseline(draft, withFlash)).toMatchObject(collision);
    expect(
      reconcileDraftWithBaseline(draft, withFlash, { [slugId("fresh")]: "draft" }),
    ).toMatchObject(collision);
    for (const id of [slugId("fresh"), "landingPages:fresh:*"])
      expect(reconcileDraftWithBaseline(draft, withFlash, { [id]: "live" })).toMatchObject({
        status: "reapplicable",
        draft: { landingPages: {} },
      });
  });

  it("puts an edited page back on its live path and keeps its other edits", () => {
    const draft = staged([{ ...saved, slug: "promo", title: "Mine" }, saved]);
    expect(reconcileDraftWithBaseline(draft, withFlash)).toMatchObject({
      conflicts: [{ key: "studio", liveValue: "studio-collection", collidingKey: "flash" }],
    });
    const result = reconcileDraftWithBaseline(draft, withFlash, { [slugId("studio")]: "live" });
    if (result.status !== "reapplicable") throw new Error("Unexpected conflict");
    const candidate = applyStagedDraft(withFlash.profile, result.draft);
    expect(findLandingPage(candidate, "studio")).toEqual({ ...saved, title: "Mine" });
    expect(parseConvertProfile(candidate).ok).toBe(true);
  });

  it("asks once when live also changed the page's own path", () => {
    const draft = staged([{ ...saved, slug: "promo" }, saved]);
    const live = {
      ...withFlash,
      profile: {
        ...base.profile,
        landingPages: [{ ...saved, slug: "studio-live" }, flash],
      } as Json,
    };
    const result = reconcileDraftWithBaseline(draft, live);
    expect(result).toMatchObject({ conflicts: [{ collidingKey: "flash" }] });
    expect(result.status === "conflict" && result.conflicts).toHaveLength(1);
    expect(reconcileDraftWithBaseline(draft, live, { [slugId("studio")]: "live" })).toMatchObject({
      status: "reapplicable",
      draft: { landingPages: {} },
    });
  });

  it("checks again when putting a path back takes one that another draft uses", () => {
    const draft = staged(
      [{ ...saved, slug: "promo" }, saved],
      [{ ...fresh, slug: "studio-collection" }, null],
    );
    expect(
      reconcileDraftWithBaseline(draft, withFlash, { [slugId("studio")]: "live" }),
    ).toMatchObject({ conflicts: [{ key: "fresh", collidingKey: "studio" }] });
  });
});

describe("landing page drafts", () => {
  it("merges unrelated live changes and asks about the rest", () => {
    const draft = draftOf("landingPages");
    const merged = reconcileDraftWithBaseline(draft, moved({ slug: "studio-edit" }));
    if (merged.status !== "reapplicable") throw new Error("Unexpected conflict");
    expect(merged.draft.landingPages["studio"]!.entry).toEqual({
      ...saved,
      slug: "studio-edit",
      title: "Edited page",
    });
    expect(reconcileDraftWithBaseline(draft, moved({ title: "Live page" }))).toMatchObject({
      status: "conflict",
      conflicts: [{ domain: "landingPages", key: "studio", field: "title" }],
    });
    const gone = {
      ...base,
      version: 8,
      digest: D2,
      profile: { ...base.profile, landingPages: [] },
    };
    expect(reconcileDraftWithBaseline(draft, gone)).toMatchObject({
      conflicts: [{ field: "*", liveValue: null }],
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
  vi.unstubAllEnvs();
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
  const node = field(label);
  if (!node) throw new Error("No field " + label);
  const select = node instanceof HTMLSelectElement;
  const proto = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  return act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });
}
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));

it("previews the page with its address, targeting and offer slots", async () => {
  await mount(<LandingPagePreview entry={saved} profile={base.profile} domain="shop.example" />);
  const frame = ".preview-frame";
  expect(shown()).toContain("Preview");
  for (const text of [
    "shop.example/pages/studio-collection",
    "The studio collection",
    "UTM sources: newsletter",
    "Countries: US, CA",
    "Customer tags: vip",
    "Split test: Studio collection",
    "Rule set: Tableware pairings",
    "Product names are unavailable.Variant 42NewAdd to bagVariant coaster-set",
  ])
    expect(shown(frame)).toContain(text);
  expect(button("Add to bag").disabled).toBe(true);
  await click("Compare devices");
  expect(container.querySelectorAll(`dialog.device-comparison ${frame}`)).toHaveLength(2);
  await mount(
    <LandingPagePreview
      entry={{ ...saved, enabled: false, offerBindings: [] }}
      profile={base.profile}
      domain="shop.example"
    />,
  );
  expect(shown()).toContain("Shoppers cannot visit this page until you set it to Live.");
  expect(shown(frame)).toContain("No offer slots yet.");
  expect(container.querySelector(".preview-page")?.getAttribute("data-brand-kit")).toBe("auto");

  await mount(
    <LandingPagePreview
      entry={{
        ...saved,
        brandKit: {
          ...DEFAULT_BRAND_KIT,
          mode: "custom",
          colors: { ...DEFAULT_BRAND_KIT.colors, bg: "#fafaf9", accent: "#0f766e" },
          shape: { radiusCardPx: 16, radiusButtonPx: 999, density: "airy" },
        },
      }}
      profile={base.profile}
      domain="shop.example"
    />,
  );
  const styledPreview = container.querySelector<HTMLElement>(".preview-page")!;
  expect(styledPreview.getAttribute("data-brand-kit")).toBe("custom");
  expect(styledPreview.getAttribute("data-brand-density")).toBe("airy");
  expect(styledPreview.style.getPropertyValue("--aw-bg")).toBe("#fafaf9");
  expect(styledPreview.style.getPropertyValue("--aw-accent")).toBe("#0f766e");
  expect(styledPreview.style.getPropertyValue("--aw-radius-card")).toBe("16px");
  expect(styledPreview.style.getPropertyValue("--aw-radius-btn")).toBe("999px");

  // Legacy data with mode: "auto_theme" renders cleanly as Auto with zero custom CSS vars
  await mount(
    <LandingPagePreview
      entry={{
        ...saved,
        brandKit: {
          ...DEFAULT_BRAND_KIT,
          mode: "auto_theme",
          colors: { ...DEFAULT_BRAND_KIT.colors, bg: "#fafaf9", accent: "#0f766e" },
        },
      }}
      profile={base.profile}
      domain="shop.example"
    />,
  );
  const legacyAutoPreview = container.querySelector<HTMLElement>(".preview-page")!;
  expect(legacyAutoPreview.getAttribute("data-brand-kit")).toBe("auto");
  expect(legacyAutoPreview.style.getPropertyValue("--aw-accent")).toBe("");

  // Invalid or corrupt localStorage draft brandKit never crashes Admin preview and falls back to Auto
  await mount(
    <LandingPagePreview
      entry={{
        ...saved,
        brandKit: {
          schemaVersion: "archway-brand-kit/1",
          colors: { bg: "not-a-hex" },
        },
      }}
      profile={base.profile}
      domain="shop.example"
    />,
  );
  const corruptPreview = container.querySelector<HTMLElement>(".preview-page")!;
  expect(corruptPreview.getAttribute("data-brand-kit")).toBe("auto");
  expect(corruptPreview.style.getPropertyValue("--aw-accent")).toBe("");
  expect(shown(frame)).toContain("Studio");
});

const page = (over: Partial<Parameters<typeof LandingPagesWorkspace>[0]> = {}) => (
  <ConvertShell reportingConfigured workspaceConfigured>
    <LandingPagesWorkspace
      source="live"
      version={7}
      digest={D1}
      profile={profile}
      applyEnabled
      tenantId={STORE}
      initialNew={false}
      {...over}
    />
  </ConvertShell>
);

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

describe("landing pages workspace", () => {
  it("shows the page status and lets the merchant change it in the draft", async () => {
    await mount(page({ initialEditKey: "studio" }));
    const status = button("Live");
    expect(status.textContent).toBe("Live");
    expect(status.getAttribute("aria-checked")).toBe("true");
    await act(async () => status.click());
    expect(status.textContent).toBe("Draft");
    expect(status.getAttribute("aria-checked")).toBe("false");
    expect(shown()).toContain("Shoppers cannot visit this page until you set it to Live.");
    await act(async () => status.click());
    expect(status.textContent).toBe("Live");
  });

  it("edits, previews, stages and publishes without touching advanced settings", async () => {
    const applied = fakeApi(base);
    await mount(page({ initialEditKey: "studio" }));
    expect(shown("h1")).toBe("The studio collection");
    expect(shown()).toContain("selling plan for slot featured");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Title", "Winter studio");
    expect(shown(".preview-frame")).toContain("Winter studio");
    await click("Save draft");
    await click("Review changes");
    await click("Publish 1 change");
    expect(findLandingPage(applied[0]!["profile"] as Json, "studio")).toEqual({
      ...saved,
      title: "Winter studio",
    });
  });

  it("refuses a path that another saved or drafted page uses", async () => {
    await mount(page({ initialEditKey: "studio" }));
    await enter("Page path", "gifts");
    expect(shown('[role="alert"]')).toBe(
      "This path is already in use. Landing page gifts uses /pages/gifts.",
    );
    expect(button("Save draft").disabled).toBe(true);
    await enter("Page path", "winter");
    await click("Save draft");
    await mount(page({ initialNew: true }));
    expect(shown("h1")).toBe("New landing page");
    // The page still shows while its first slot has no variant.
    expect(shown(".preview-frame")).toContain("New collection");
    await enter("Variant ID", "mug");
    await enter("Page path", "winter");
    expect(shown('[role="alert"]')).toContain(
      "This path is already in use. Landing page studio uses /pages/winter.",
    );
    await enter("Page path", "spring");
    await enter("Page ID", "gifts");
    expect(shown('[role="alert"]')).toContain("Key gifts already exists.");
    await enter("Page ID", "spring");
    await click("Save draft");
    expect(router.replace).toHaveBeenCalledWith("/landing-pages?edit=spring");
  });

  it.each([
    ["new", staged([{ ...gifts, key: "fresh", slug: "promo" }, null]), "fresh"],
    ["edited", staged([{ ...saved, slug: "promo" }, saved]), "studio"],
  ])("offers another path or none when a %s page's path was taken", async (_name, draft, key) => {
    fakeApi(withFlash);
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    await mount(page({ initialEditKey: key }));
    await click("Review changes");
    const conflict = `dialog [aria-label="Page path of ${key}"]`;
    expect(shown(conflict)).toContain(
      "Live store valueUsed by landing page flash (promo)Your draft valuepromo",
    );
    expect(shown("dialog")).not.toContain("Keep my edit");
    const link = container.querySelector<HTMLAnchorElement>(`${conflict} a`)!;
    expect(link.textContent).toBe(`Edit ${key}`);
    expect(link.getAttribute("href")).toBe(`/landing-pages?edit=${key}`);
    // The editor behind the closed review now names the page that took the path.
    link.addEventListener("click", (event) => event.preventDefault());
    await act(async () => link.click());
    expect(container.querySelector("dialog")).toBeNull();
    expect(shown('[role="alert"]')).toContain(
      "This path is already in use. Landing page flash uses /pages/promo.",
    );
    await click("Review changes");
    await click("Drop this change");
    expect(shown(".save-bar")).toContain("Nothing left to publish.");
  });

  it("asks before planning when removing a draft brings back a path another draft took", async () => {
    fakeApi(base);
    await mount(page({ initialEditKey: "studio" }));
    await enter("Page path", "other");
    await click("Save draft");
    await mount(page({ initialNew: true }));
    await enter("Variant ID", "mug");
    await enter("Page ID", "second");
    await enter("Page path", "studio-collection");
    await click("Save draft");
    await mount(page());
    await click("Remove draft of studio");
    await click("Review changes");
    expect(shown('dialog [role="status"]')).toBe(
      "Two landing pages use the same page path. Edit the path or drop the conflicting change before publishing.",
    );
    const conflict = 'dialog [aria-label="Page path of second"]';
    expect(shown(conflict)).toContain("Used by landing page studio (studio-collection)");
    expect(container.querySelector(`${conflict} a`)!.textContent).toBe("Edit second");
    expect(shown("dialog")).not.toContain("Keep my edit");
    expect(shown("dialog")).not.toContain("Publish");
    await click("Drop this change");
    expect(shown(".save-bar")).toContain("Nothing left to publish.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("copies a stale draft as it was drafted", async () => {
    const mine = { ...saved, title: "Mine" };
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(staged([mine, saved])));
    const newer = moved({ cmsDocumentRef: "cms://collections/new" });
    await mount(page({ ...newer, profile: newer.profile as unknown as typeof profile }));
    await click("Duplicate studio");
    const copy = stagedDomainEdits(readStoredDraft(SCOPE), "landingPages").at(-1)!;
    expect(copy.entry).toMatchObject({
      key: "studio-copy",
      title: "Mine",
      cmsDocumentRef: saved["cmsDocumentRef"],
    });
  });

  it("shows targeting values with commas without letting them be edited", async () => {
    const targeting = { utmSources: ["newsletter"], utmCampaigns: ["winter,2026"] };
    const commas = parseConvertProfile({
      ...profile,
      landingPages: [{ ...full, targeting }],
    });
    if (!commas.ok) throw new Error(commas.errors.join("\n"));
    await mount(page({ profile: commas.value, initialEditKey: "studio" }));
    expect(field("Link campaigns")).toBeUndefined();
    expect(shown()).toContain(
      'Link campaigns: "winter,2026". Saved values contain commas. Edit this list in Source JSON to avoid splitting them.',
    );
    await enter("Link sources", "newsletter, social");
    await click("Save draft");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "landingPages");
    expect(edit!.entry["targeting"]).toEqual({
      ...targeting,
      utmSources: ["newsletter", "social"],
    });
  });

  it("only offers experiments made for landing pages", async () => {
    await mount(page({ initialNew: true }));
    const options = [...(field("Experiment") as HTMLSelectElement).options].map((o) => o.value);
    expect(options).toEqual(["", "studio-edit"]);
  });

  it("duplicates into the list without reopening the copy", async () => {
    await mount(page());
    await click("Duplicate studio");
    expect(router.push).toHaveBeenCalledWith("/landing-pages?edit=studio-copy");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "landingPages");
    expect(edit!.entry).toMatchObject({ slug: "studio-collection-copy", enabled: false });
    expect(edit!.entry).not.toHaveProperty("experimentKey");
    await mount(page({ initialEditKey: "studio-copy" }));
    await mount(page());
    expect(router.push).toHaveBeenCalledOnce();
    expect(shown("main")).toContain("DraftDraft changes");
    await click("Remove draft of studio-copy");
    expect(container.querySelector(".save-bar")).toBeNull();
  });

  it("shows conflicting offer slots and targeting in plain words, and discards", async () => {
    fakeApi(
      moved({
        offerBindings: [{ slotKey: "featured", variantId: "bowl", badge: "Sale" }],
        targeting: { countries: ["GB"] },
      }),
    );
    await mount(page({ initialEditKey: "studio" }));
    await click("Remove offer slot 1");
    await enter("Countries", "FR");
    await click("Save draft");
    await click("Review changes");
    expect(shown('dialog [aria-label="Offer slots of studio"]')).toContain(
      "Live store valuefeatured: bowl (Sale)Your draft valueaccessories: coaster-set",
    );
    expect(shown('dialog [aria-label="Targeting of studio"]')).toContain(
      "Live store valueCountries GBYour draft valueUTM sources newsletter; Countries FR; Customer tags vip",
    );
    await click("Discard all");
    expect(router.push).toHaveBeenCalledWith("/landing-pages");
    expect(sessionStorage).toHaveLength(0);
  });

  it("names a page that live removed", async () => {
    const gone = { version: 8, digest: D2, profile: { ...base.profile, landingPages: [] } };
    fakeApi(gone);
    await mount(page({ initialEditKey: "studio" }));
    await enter("Title", "Mine");
    await click("Save draft");
    await click("Review changes");
    expect(shown("dialog h3")).toBe("Whole landing page");
    expect(shown("dialog")).toContain("Removed from the storeYour draft valueMine");
  });

  it("reveals both missing identifiers when adding an offer", async () => {
    await mount(page({ initialEditKey: "studio" }));
    const details = field("Slot key")!.closest("table")!;
    await click("Add offer");
    const invalid = details.querySelectorAll('input[aria-invalid="true"]');
    expect([...invalid].map((input) => input.closest("label")?.textContent)).toEqual([
      "Slot key",
      "Variant ID",
    ]);
  });

  it("groups landing page technical fields in one disclosure", async () => {
    await mount(page({ initialEditKey: "studio" }));
    expect(
      [...container.querySelectorAll("summary")].filter(
        (el) => el.textContent === "For developers" && !el.closest("[hidden]"),
      ),
    ).toHaveLength(1);
    const details = field("Slot key")!.closest("table")!;
    expect(
      [...details.querySelectorAll<HTMLInputElement>("td:first-child input")]
        .slice(0, 4)
        .map((node) => node.value),
    ).toEqual(["featured", "gid://shopify/ProductVariant/42", "accessories", "coaster-set"]);
    expect(
      field("Store content document")!.closest("details")?.querySelector("summary")?.textContent,
    ).toBe("For developers");
    expect(shown(".preview-frame")).not.toMatch(/gid:\/\/|Slot key|Variant ID/);
  });
  it("edits Brand Kit theme mode, displays live WCAG contrast badge, previews CSS vars, and imports sampled theme JSON", async () => {
    await mount(page({ initialEditKey: "studio" }));
    // Defaults to auto-match store theme CSS with 1-line helper
    await click("Look and colors");
    expect(shown(".brand-kit-fields")).toContain("Match the store theme");
    expect(shown(".brand-kit-fields")).toContain(
      "automatically matches your store's theme colors, fonts, and button radius",
    );
    expect(container.querySelector(".preview-page")?.getAttribute("data-brand-kit")).toBe("auto");

    // Switch to Set my own colors
    const customRadio = container.querySelector<HTMLInputElement>(
      'input[type="radio"][value="custom"]',
    )!;
    await act(async () => customRadio.click());

    // Live WCAG 2.1 AA pass badge and live preview custom CSS variables
    expect(shown(".brand-kit-contrast")).toContain("WCAG 2.1 AA pass");
    const previewEl = container.querySelector<HTMLElement>(".preview-page")!;
    expect(previewEl.getAttribute("data-brand-kit")).toBe("custom");
    expect(previewEl.style.getPropertyValue("--aw-accent")).toBe("#1d4ed8");

    // Lower contrast triggers live WCAG 2.1 AA warning badge AND blocks saving with an inline error
    await enter("Accent", "#fde68a");
    expect(shown(".brand-kit-contrast")).toContain("WCAG 2.1 AA contrast issue");
    expect(shown(".preview-stack .brand-kit-contrast")).toContain("Button text is hard to read");
    expect(shown(".preview-stack .brand-kit-contrast")).toContain(
      "White on #fde68a is 1.25 to 1. It needs 4.5 to 1.",
    );
    expect(shown('[role="alert"]')).toContain("WCAG 2.1 AA contrast");
    expect(shown('[role="alert"]')).toContain("Button text is hard to read");
    expect(button("Save draft").disabled).toBe(true);

    await click("Use dark button text");
    expect(shown(".brand-kit-contrast")).toContain("WCAG 2.1 AA pass");
    expect(button("Save draft").disabled).toBe(false);
    await enter("Accent", "#111111");
    await click("Use light button text");
    expect(shown(".brand-kit-contrast")).toContain("WCAG 2.1 AA pass");
    expect(button("Save draft").disabled).toBe(false);
    // Import live theme JSON rejects malformed JSON without breaking the form
    expect(container.querySelector(".brand-kit-import summary")?.textContent).toContain(
      "Paste sampled theme",
    );
    const importArea = container.querySelector<HTMLTextAreaElement>(".brand-kit-import textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        importArea,
        '{"__proto__":{"polluted":true}}',
      );
      importArea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Import colors");
    expect(shown(".brand-kit-import")).toContain("Unsafe sampled theme JSON");
    expect(importArea.getAttribute("aria-invalid")).toBe("true");
    expect(importArea.closest("details")?.querySelector("button")?.disabled).toBe(true);

    // Import valid sampled theme JSON populates all tokens, updates contrast badge and preview
    const sampled = JSON.stringify({
      colors: {
        bg: "#fafaf9",
        surface: "#f5f5f4",
        fg: "#1c1917",
        mutedFg: "#57534e",
        accent: "#0f766e",
        accentFg: "#ffffff",
        border: "#e7e5e4",
      },
      typography: {
        displayFont: "Instrument Sans, sans-serif",
        bodyFont: "Inter, sans-serif",
      },
      shape: {
        radiusCardPx: 14,
        radiusButtonPx: 20,
      },
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        importArea,
        sampled,
      );
      importArea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Import colors");
    expect(shown(".brand-kit-contrast")).toContain("WCAG 2.1 AA pass");
    expect(shown(".brand-kit-import")).toContain("Sampled colors loaded");
    expect(previewEl.style.getPropertyValue("--aw-bg")).toBe("#fafaf9");
    expect(previewEl.style.getPropertyValue("--aw-accent")).toBe("#0f766e");
    expect(previewEl.style.getPropertyValue("--aw-radius-card")).toBe("14px");
    expect(previewEl.style.getPropertyValue("--aw-radius-btn")).toBe("20px");

    // Save draft persists the imported Brand Kit once contrast passes
    expect(button("Save draft").disabled).toBe(false);
    await click("Save draft");
    const [stagedEdit] = stagedDomainEdits(readStoredDraft(SCOPE), "landingPages");
    expect(stagedEdit!.entry["brandKit"]).toMatchObject({
      schemaVersion: BRAND_KIT_SCHEMA_VERSION,
      mode: "custom",
      colors: { bg: "#fafaf9", accent: "#0f766e" },
      shape: { radiusCardPx: 14, radiusButtonPx: 20 },
    });
  });

  it("warns about saved colors before switching to the store theme without a logo", async () => {
    const withColors = parseConvertProfile({
      ...profile,
      landingPages: [{ ...full, brandKit: { ...DEFAULT_BRAND_KIT, mode: "custom" } }],
    });
    if (!withColors.ok) throw new Error(withColors.errors.join("\n"));
    await mount(page({ profile: withColors.value, initialEditKey: "studio" }));
    const auto = container.querySelector<HTMLInputElement>('input[value="auto_theme"]')!;
    await act(async () => auto.click());
    expect(shown(".brand-kit-fields")).toContain("Publishing removes the saved custom colors.");
  });

  it("warns before saving when switching from a custom Brand Kit with logo assets to Auto", async () => {
    const withLogoKit = parseConvertProfile({
      ...profile,
      landingPages: [
        {
          ...full,
          brandKit: {
            ...DEFAULT_BRAND_KIT,
            mode: "custom",
            assets: { logoUrl: "https://cdn.example.com/logo.svg" },
          },
        },
      ],
    });
    if (!withLogoKit.ok) throw new Error(withLogoKit.errors.join("\n"));
    await mount(page({ profile: withLogoKit.value, initialEditKey: "studio" }));
    expect(shown(".brand-kit-fields")).not.toContain("including its logo assets");

    const autoRadio = container.querySelector<HTMLInputElement>(
      'input[type="radio"][value="auto_theme"]',
    )!;
    await act(async () => autoRadio.click());
    expect(shown(".brand-kit-fields")).toContain(
      "Switching to Auto removes the saved custom Brand Kit, including its logo assets.",
    );
  });
});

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
const source = () => container.querySelector<HTMLTextAreaElement>("#profile")!;

describe("configuration handoff for all four parts", () => {
  it.each<[string, DraftDomain[]]>([
    ["1 draft change from Landing pages.", ["landingPages"]],
    ["2 draft changes from Blocks and Landing pages.", ["blocks", "landingPages"]],
    [
      "3 draft changes from Promos, Blocks and Landing pages.",
      ["promos", "blocks", "landingPages"],
    ],
  ])("names where the changes come from: %s", async (message, domains) => {
    await open(draftOf(...domains));
    expect(shown(".staged-banner")).toContain(`You have ${message}`);
  });

  it("loads and discards every part together", async () => {
    const all = draftOf("promos", "surveys", "blocks", "landingPages");
    await open(all);
    expect(shown(".staged-banner")).toContain(
      "You have 4 draft changes from Promos, Surveys, Blocks and Landing pages.",
    );
    const before = source().value;
    await click("Load draft changes");
    await settle();
    expect(JSON.parse(source().value)).toEqual(
      JSON.parse(JSON.stringify(applyStagedDraft(base.profile, all))),
    );
    expect(button("Publish").disabled).toBe(false);
    await click("Discard all");
    expect(source().value).toBe(before);
    expect(sessionStorage).toHaveLength(0);
  });
});

it("never offers an editable sample when a configured store cannot be loaded", async () => {
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.org/v1/config/export");
  vi.stubEnv("CONVERT_TENANT_ID", STORE);
  headerMock.mockResolvedValue(new Headers({ authorization: "Bearer gateway-user-credential" }));
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async () => Response.json({ error: "down" }, { status: 503 })),
  );
  for (const query of [{}, { edit: "studio" }, { new: "1" }]) {
    const html = render(await Landing({ searchParams: Promise.resolve(query) }));
    expect(html).toContain('role="alert"');
    expect(html).not.toMatch(/Sample data|studio collection|New landing page|<form/);
  }
});
