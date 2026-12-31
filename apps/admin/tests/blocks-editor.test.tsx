// @vitest-environment happy-dom
import "./form-controls";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlockSchema, parseConvertProfile } from "@archwayai/convert-config/schema";
import {
  renderPostPurchaseOffer,
  type PostPurchaseSession,
} from "../../../packages/post-purchase/src/index.ts";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({ usePathname: () => "/blocks", useRouter: () => router }));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import { BlockPreview } from "../src/app/blocks/block-preview";
import { BlocksWorkspace } from "../src/app/blocks/blocks-workspace";
import Blocks from "../src/app/blocks/page";
import {
  blockAdvancedSettings,
  blockDefaults,
  blockFormFromEntry,
  blockTypes,
  buildBlockEntry,
  defaultSlotForType,
  defaultSurfaceForType,
  duplicateBlock,
  newStep,
  newTier,
  typeDefaults,
  type BlockForm,
  type BlockType,
} from "../src/app/config/block-builder";
import Editor from "../src/app/config/editor";
import type { Json } from "../src/app/config/promo-builder";
import {
  applyStagedDraft,
  createEdit,
  draftStorageKey,
  findBlock,
  hasMonetaryChange,
  parseDraft,
  readStoredDraft,
  reconcileDraftWithBaseline,
  revertStagedDraft,
  stageDomainEdit,
  stagedDomainEdits,
  type WorkspaceDraft,
} from "../src/app/draft-store";
import { ConvertShell } from "../src/app/shell";
import { review } from "../src/plan";
import { sample } from "../src/sample";
import { POST_PURCHASE_SLOT } from "../src/slots";

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);
const D3 = "3".repeat(64);
const STORE = "2addbd77-1599-4bd3-953b-24a2e136b818";
const SCOPE = `live:${STORE}`;

const attributeBinding = { mode: "inherit_from_cart", requiredKeys: ["Size"] };
const flowBindings = { teapot: { configuratorFlowKey: "engrave" } };
const bundles = [
  {
    type: "lines_merge",
    parentVariantId: "set",
    title: "Tea set",
    components: [{ variantId: "teapot", quantity: 2 }],
    fixedBundlePriceCents: 4500,
  },
];
const place = (key: string, blockType: BlockType): Json => ({
  key,
  blockType,
  surface: defaultSurfaceForType(blockType),
  slot: defaultSlotForType(blockType),
  displayOrder: 4,
  enabled: true,
});

/** Every block type with every setting it can have. */
const full: Readonly<Record<BlockType, Json>> = {
  upsell_offer: {
    ...place("pair", "upsell_offer"),
    heading: "Complete the set",
    ctaLabel: "Add to order",
    maxItems: 2,
    rulesetKey: "pairings",
    variantIds: ["teapot", "gid://shopify/ProductVariant/42"],
    experimentKey: "checkout-pair",
    quantityBreakTiers: [{ minQuantity: 2, percentOff: 10 }],
    cartTransformBundles: bundles,
    currencyCode: "CAD",
    customAttributes: [{ key: "Gift", value: "Yes" }],
    attributeBinding,
    flowBindings,
  },
  callout_banner: {
    ...place("care", "callout_banner"),
    tone: "warning",
    title: "Stoneware care",
    body: "Let pieces cool before rinsing.",
  },
  survey_card: { ...place("source", "survey_card"), surveyKey: "discovery" },
  control_holdout: {
    ...place("baseline", "control_holdout"),
    experimentKey: "checkout-pair",
    label: "Quiet group",
  },
  smart_cart_progress_bar: {
    ...place("progress", "smart_cart_progress_bar"),
    currencyCode: "EUR",
    excludedVariantIds: ["gift-card"],
    excludedTags: ["wholesale"],
    tiers: [
      { thresholdCents: 5000, rewardType: "free_shipping", label: "Free shipping" },
      {
        thresholdCents: 7550,
        rewardType: "free_gift",
        label: "Free mug",
        completedLabel: "Mug added",
        giftVariantId: "mug",
      },
      { thresholdCents: 10000, rewardType: "percent_discount", label: "10%", discountPercent: 10 },
      { thresholdCents: 20000, rewardType: "fixed_discount", label: "Save", discountCents: 1599 },
    ],
  },
  smart_cart_cross_sell: {
    ...place("cart-offer", "smart_cart_cross_sell"),
    heading: "Pairs well with",
    ctaLabel: "Add to cart",
    maxItems: 6,
    showSubscriptionToggle: true,
    sellingPlanGroupKey: "monthly",
    quantityBreakTiers: [{ minQuantity: 3, fixedCentsOff: 250 }],
    currencyCode: "JPY",
  },
  smart_cart_addon: {
    ...place("protect", "smart_cart_addon"),
    heading: "Shipping protection",
    description: "Covers loss and damage.",
    variantId: "protection",
    ctaLabel: "Protect it",
    defaultEnabled: true,
    allowSubscriptionUpgrade: true,
    sellingPlanId: "plan-1",
    requiredProductIds: ["bowl"],
    requiredVariantIds: ["bowl-1"],
    requiredTags: ["fragile"],
    autoRemoveOrphan: true,
    customAttributes: [{ key: "Type", value: "Protection" }],
  },
  post_purchase_funnel: {
    ...place("final-offer", "post_purchase_funnel"),
    steps: [
      {
        stepKey: "tea",
        heading: "Add a matching teapot",
        subheading: "Made in the same studio.",
        variantId: "teapot",
        discountPercent: 15,
        timerSeconds: 90,
        quantityBreakTiers: [{ minQuantity: 2, percentOff: 5 }],
        attributeBinding,
        flowBindings,
        acceptNextStepKey: "cups",
      },
      { stepKey: "cups", heading: "Cups to match", rulesetKey: "pairings" },
    ],
  },
};
const types = blockTypes.map(([type]) => type);

const parsed = parseConvertProfile({ ...sample, blocks: types.map((type) => full[type]) });
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
const profile = parsed.value;
const base = { version: 7, digest: D1, profile: profile as Json };
const saved = (type: BlockType) => findBlock(base.profile, String(full[type]["key"]))!;
const withBlock = (entry: Json, from = base.profile): Json => ({
  ...from,
  blocks: (from["blocks"] as Json[]).map((block) =>
    block["key"] === entry["key"] ? entry : block,
  ),
});
const moved = (entry: Json) => ({ version: 8, digest: D2, profile: withBlock(entry) });

function build(existing: Json | undefined, form: BlockForm): Json {
  const result = buildBlockEntry(existing, form);
  if (!result.ok) throw new Error(result.message);
  expect(BlockSchema.safeParse(result.entry).error).toBeUndefined();
  expect(typeof result.entry["enabled"]).toBe("boolean");
  return result.entry;
}
const edited = (type: BlockType, change: Partial<BlockForm>) =>
  build(saved(type), { ...blockFormFromEntry(saved(type)), ...change });
function refused(type: BlockType, change: Partial<BlockForm>, entry = saved(type)) {
  const result = buildBlockEntry(entry, { ...blockFormFromEntry(entry), ...change });
  return result.ok ? "accepted" : result.message;
}
const barRefused = (change: Partial<BlockForm>) => refused("smart_cart_progress_bar", change);
const fresh = (type: BlockType, change: Partial<BlockForm> = {}): BlockForm => ({
  ...blockDefaults,
  ...typeDefaults(type),
  ...change,
});
const draftOf = (...edits: [Json, Json | null][]) =>
  edits.reduce<WorkspaceDraft | null>(
    (draft, [entry, from]) => stageDomainEdit(draft, "blocks", base, createEdit(entry, from)),
    null,
  )!;
const conflictsOf = (...args: Parameters<typeof reconcileDraftWithBaseline>) => {
  const result = reconcileDraftWithBaseline(...args);
  return result.status === "conflict" ? result.conflicts.map(({ field }) => field) : [];
};

const goal = { thresholdCents: 5000, rewardType: "free_shipping", label: "Free shipping" };
const offered = (entry: Json, variantId = "cup") =>
  renderPostPurchaseOffer(
    {
      tenantId: "tenant",
      orderId: "order",
      signingKey: "test-only-signing-key",
      stepStartedAt: 1000,
      paymentSucceeded: true,
      funnel: BlockSchema.parse(entry) as PostPurchaseSession["funnel"],
      rulesets: [],
      context: {
        cart: { currencyCode: "USD", subtotalCents: 0, lines: [] },
        catalog: [
          {
            variantId,
            productId: "p",
            collectionIds: [],
            priceCents: 1000,
            available: true,
          },
        ],
      },
    },
    1000,
  ).status;
const createStep = (variantId: string) =>
  buildBlockEntry(
    undefined,
    fresh("post_purchase_funnel", { steps: [{ ...newStep, heading: "Cup", variantId }] }),
  );

/** A progress bar in euros with one tier, and the store that has it. */
const euro = { ...saved("smart_cart_progress_bar"), tiers: [goal] };
const barIn = (currencyCode: string, thresholdCents: number, label = "Free shipping"): Json => ({
  ...euro,
  currencyCode,
  tiers: [{ ...goal, thresholdCents, label }],
});
const euroStore = { version: 7, digest: D1, profile: withBlock(euro) };
const drafted = (entry: Json) =>
  stageDomainEdit(null, "blocks", euroStore, createEdit(entry, euro)) as WorkspaceDraft;
const settled = (...args: Parameters<typeof reconcileDraftWithBaseline>) => {
  const result = reconcileDraftWithBaseline(...args);
  if (result.status !== "reapplicable") throw new Error("Unexpected conflict");
  return findBlock(applyStagedDraft(args[1].profile, result.draft), "progress");
};

const revert = (loaded: Json, current: Json) =>
  revertStagedDraft(withBlock(current), drafted(loaded), euroStore.profile);
const reverted = (entry: Json) => ({ ok: true, profile: withBlock(entry) });
const expand = (fixedUnitPriceCents: number) => [
  { type: "line_expand", components: [{ merchandiseId: "a", fixedUnitPriceCents }] },
];
const changed = (a: unknown, b: unknown) => hasMonetaryChange("cartTransformBundles", a, b);

describe("block entries", () => {
  it.each(types)("opens and saves %s without inventing a change", (type) => {
    for (const entry of [full[type], saved(type)])
      expect(build(entry, blockFormFromEntry(entry))).toEqual(entry);
    expect(edited(type, { enabled: false, displayOrder: "9" })).toEqual({
      ...saved(type),
      enabled: false,
      displayOrder: 9,
    });
  });

  it.each<[BlockType, Partial<BlockForm>, Json]>([
    [
      "upsell_offer",
      { quantityBreaks: "2:10, 4:15", variantIds: "a, b" },
      { variantIds: ["a", "b"] },
    ],
    ["callout_banner", { tone: "success" }, { tone: "success" }],
    ["survey_card", { surveyKey: "discovery" }, { slot: "thank_you_after_details" }],
    ["control_holdout", { experimentKey: "checkout-pair" }, { surface: "checkout" }],
    [
      "smart_cart_progress_bar",
      { currencyCode: "usd" },
      {
        currencyCode: "USD",
        tiers: [
          {
            thresholdCents: 5000,
            rewardType: "free_shipping",
            label: "Free shipping",
            completedLabel: "You unlocked free shipping",
          },
        ],
      },
    ],
    ["smart_cart_cross_sell", { showSubscriptionToggle: true }, { showSubscriptionToggle: true }],
    ["smart_cart_addon", { variantId: "gift-wrap" }, { variantId: "gift-wrap", surface: "cart" }],
    [
      "post_purchase_funnel",
      { steps: [{ ...newStep, heading: "Add a cup!", variantId: "cup" }] },
      { steps: [{ stepKey: "add-a-cup", heading: "Add a cup!", variantId: "cup" }] },
    ],
  ])("creates a %s", (type, change, expected) => {
    const entry = build(undefined, fresh(type, change));
    expect(entry).toMatchObject({ ...expected, blockType: type, enabled: true });
    expect(parseConvertProfile({ ...sample, blocks: [...sample.blocks, entry] }).ok).toBe(true);
  });

  it("leaves omitted defaults out of an entry that omitted them", () => {
    const sparse: Json = {
      key: "sparse",
      blockType: "smart_cart_addon",
      surface: "cart",
      slot: "before_total",
      enabled: true,
      heading: "Gift wrap",
      variantId: "wrap",
    };
    expect(build(sparse, { ...blockFormFromEntry(sparse), heading: "Wrap it" })).toEqual({
      ...sparse,
      heading: "Wrap it",
    });
    const { enabled: _enabled, ...unset } = sparse;
    expect(build(unset, blockFormFromEntry(unset))).toEqual(sparse);
  });

  it("explains what is wrong in plain words", () => {
    expect(refused("upsell_offer", { blockType: "callout_banner" })).toContain(
      "Block pair is saved as Product offer.",
    );
    expect(refused("upsell_offer", { surface: "cart" })).toContain(
      "cannot appear in this location",
    );
    expect(refused("upsell_offer", { maxItems: "4" })).toContain("from 1 to 3.");
    expect(refused("upsell_offer", { variantIds: "a,b,c,d" })).toContain("up to 3");
    expect(refused("upsell_offer", { quantityBreaks: "4:10, 2:5" })).toContain("ascending order");
    expect(refused("upsell_offer", { displayOrder: "-1" })).toContain("from 0 to 1000.");
    expect(refused("smart_cart_cross_sell", { maxItems: "7" })).toContain("from 1 to 6.");
    expect(refused("callout_banner", { body: "<b>Hi</b>" })).toContain("angle brackets");
    expect(refused("control_holdout", { experimentKey: "" })).toContain("Choose the experiment");
    expect(refused("survey_card", { surveyKey: "" })).toBe("Choose a survey to show.");
    expect(refused("smart_cart_addon", { variantId: " " })).toBe("Enter a variant ID.");
    expect(refused("callout_banner", { key: "Bad key" })).toContain("lowercase letters");
  });

  it("reads tier amounts at the currency's own precision and never guesses a currency", () => {
    const { tiers } = blockFormFromEntry(saved("smart_cart_progress_bar"));
    expect(tiers.map((tier) => tier.threshold)).toEqual(["50", "75.5", "100", "200"]);
    expect(tiers[3]!.discountAmount).toBe("15.99");
    const [first] = tiers;
    for (const currencyCode of ["", "US", "ZZZ"])
      expect(barRefused({ currencyCode })).toBe(
        "Enter a 3-letter currency code such as USD or EUR.",
      );
    expect(barRefused({ tiers: [{ ...first!, threshold: "50.555" }] })).toContain(
      "up to 2 decimals",
    );
    expect(barRefused({ tiers: [{ ...first!, threshold: "0" }] })).toContain("above 0");
    expect(barRefused({ tiers: [] })).toContain("Add 1 to 5 tiers.");
    expect(barRefused({ tiers: [first!, { ...first!, label: "Same" }] })).toContain(
      "different threshold",
    );
    for (const [rewardType, message] of [
      ["free_gift", "gift variant ID"],
      ["percent_discount", "percent discount"],
      ["fixed_discount", "fixed discount"],
    ] as const)
      expect(
        barRefused({ tiers: [{ ...newTier, threshold: "5", label: "x", rewardType }] }),
      ).toContain(message);

    const yen = edited("smart_cart_progress_bar", { currencyCode: "JPY", tiers: [first!] });
    expect(yen["tiers"]).toEqual([
      { thresholdCents: 50, rewardType: "free_shipping", label: "Free shipping" },
    ]);
    expect(yen["excludedTags"]).toEqual(["wholesale"]);
  });

  it("requires a currency while saved bundles have fixed prices", () => {
    expect(refused("upsell_offer", { currencyCode: "" })).toContain(
      "Keep a 3-letter currency code.",
    );
    const percentOnly = {
      ...saved("upsell_offer"),
      cartTransformBundles: [
        {
          type: "lines_merge",
          parentVariantId: "set",
          title: "Set",
          components: [{ variantId: "a", quantity: 1 }],
          discountPercent: 5,
        },
      ],
    };
    expect(refused("upsell_offer", { currencyCode: "" }, percentOnly)).toBe("accepted");
  });

  it("keeps fixed-amount quantity breaks and every other hidden setting", () => {
    expect(blockFormFromEntry(saved("smart_cart_cross_sell")).quantityBreaks).toBe("");
    expect(edited("smart_cart_cross_sell", { heading: "New", quantityBreaks: "2:5" })).toEqual({
      ...saved("smart_cart_cross_sell"),
      heading: "New",
    });
    expect(edited("upsell_offer", { quantityBreaks: "" })).not.toHaveProperty("quantityBreakTiers");
    expect(blockAdvancedSettings(saved("upsell_offer"))).toEqual([
      "bundles",
      "custom line attributes",
      "line attribute rules",
      "configurator links",
    ]);
    expect(blockAdvancedSettings(saved("smart_cart_cross_sell"))).toEqual([
      "fixed-amount quantity breaks",
      "selling plan group",
    ]);
    expect(blockAdvancedSettings(saved("smart_cart_addon"))).toHaveLength(6);
    expect(blockAdvancedSettings(saved("post_purchase_funnel"))).toContain(
      "next step after accepting",
    );
    expect(blockAdvancedSettings(saved("callout_banner"))).toEqual([]);
  });

  it("keeps step keys and hidden step settings, and names new steps uniquely", () => {
    const { steps } = blockFormFromEntry(saved("post_purchase_funnel"));
    const [tea, cups] = steps;
    const added = { ...newStep, heading: "Tea", variantId: "leaf" };
    const entry = edited("post_purchase_funnel", {
      steps: [
        { ...tea!, heading: "Renamed", timerSeconds: "" },
        cups!,
        added,
        { ...added, heading: "!!" },
      ],
    });
    const [savedTea, savedCups] = saved("post_purchase_funnel")["steps"] as Json[];
    const { timerSeconds: _timer, ...kept } = savedTea!;
    expect(entry["steps"]).toEqual([
      { ...kept, heading: "Renamed" },
      savedCups,
      { stepKey: "tea-2", heading: "Tea", variantId: "leaf" },
      { stepKey: "step-4", heading: "!!", variantId: "leaf" },
    ]);
    expect(refused("post_purchase_funnel", { steps: [tea!] })).toContain(
      "Step tea leads to step cups. Keep that step",
    );
    expect(
      refused("post_purchase_funnel", { steps: [{ ...tea!, variantId: "" }, cups!] }),
    ).toContain("Choose a ruleset or enter a variant ID for offer step 1.");
    // A new step never takes over the hidden settings of the one it replaces.
    const replaced = edited("post_purchase_funnel", { steps: [cups!, added] });
    expect((replaced["steps"] as Json[])[1]).toEqual({
      stepKey: "tea-2",
      heading: "Tea",
      variantId: "leaf",
    });
  });

  it("creates funnels that the post-purchase runtime offers", () => {
    const step = { ...newStep, heading: "Cup", variantId: "cup" };
    const create = (change: Partial<typeof step>) =>
      build(undefined, fresh("post_purchase_funnel", { steps: [{ ...step, ...change }] }));
    const entry = create({});
    expect(entry["slot"]).toBe(POST_PURCHASE_SLOT);
    expect(offered(entry)).toBe("offered");
    // What the runtime does with the values the form now refuses.
    expect(offered({ ...entry, slot: "after_payment" })).toBe("complete");
    const [built] = entry["steps"] as Json[];
    expect(offered({ ...entry, steps: [{ ...built, discountPercent: 1.5 }] })).toBe("invalid");
    expect(offered({ ...entry, steps: [{ ...built, timerSeconds: 10 }] })).toBe("invalid");
    for (const [discountPercent, timerSeconds] of [
      ["0", "15"],
      ["99", "600"],
    ] as const)
      expect(offered(create({ discountPercent, timerSeconds }))).toBe("offered");
    // Valid, although the runtime never shows an offer that would cost nothing.
    expect(offered(create({ discountPercent: "100" }))).toBe("complete");
  });

  it("only accepts whole step discounts and timers from 15 to 600 seconds", () => {
    const legacy = {
      ...saved("post_purchase_funnel"),
      steps: [
        {
          stepKey: "tea",
          heading: "Tea",
          variantId: "tea",
          discountPercent: 1.5,
          timerSeconds: 10,
        },
      ],
    };
    const [step] = blockFormFromEntry(legacy).steps;
    const attempt = (change: Partial<typeof newStep>) =>
      refused("post_purchase_funnel", { steps: [{ ...step!, ...change }] }, legacy);
    for (const discountPercent of ["2.5", "-1", "101"])
      expect(attempt({ discountPercent })).toBe(
        "Enter each step discount as a whole number from 0 to 100.",
      );
    for (const timerSeconds of ["0", "14", "601", "30.5"])
      expect(attempt({ timerSeconds })).toBe(
        "Enter each timer in seconds as a whole number from 15 to 600.",
      );
    // Values saved earlier stay until someone changes them.
    expect(attempt({ heading: "Green tea" })).toBe("accepted");
    const added = { ...newStep, heading: "New", variantId: "cup" };
    for (const change of [{ discountPercent: "1.5" }, { timerSeconds: "10" }])
      expect(refused("post_purchase_funnel", { steps: [{ ...added, ...change }] })).toContain(
        "as a whole number",
      );
  });

  it("only accepts slots the storefront asks for, and leaves an untouched saved one alone", () => {
    const funnel = { ...saved("post_purchase_funnel"), slot: "after_payment" };
    expect(refused("post_purchase_funnel", { enabled: false }, funnel)).toBe("accepted");
    expect(refused("post_purchase_funnel", { slot: "after_items" }, funnel)).toBe(
      "Post-purchase funnels must use slot purchase.checkout.post-purchase.render.",
    );
    expect(refused("post_purchase_funnel", { slot: POST_PURCHASE_SLOT }, funnel)).toBe("accepted");
    expect(duplicateBlock(funnel, [])["slot"]).toBe(POST_PURCHASE_SLOT);

    for (const surface of ["checkout", "thank_you", "order_status"] as const) {
      const banner = (slot: string) =>
        buildBlockEntry(undefined, fresh("callout_banner", { surface, slot }));
      for (const slot of ["After Items", "", "_items", POST_PURCHASE_SLOT])
        expect(banner(slot)).toEqual({
          ok: false,
          message:
            "Use a slot of lowercase letters, numbers, hyphens or underscores, such as after_items.",
        });
      expect(banner("after_items").ok).toBe(true);
      const legacy = { ...saved("callout_banner"), surface, slot: "After Items" };
      expect(refused("callout_banner", { title: "New" }, legacy)).toBe("accepted");
      expect(refused("callout_banner", { slot: "After Total" }, legacy)).toContain("Use a slot of");
      expect(duplicateBlock(legacy, [])["slot"]).toBe(
        defaultSlotForType("callout_banner", surface),
      );
    }
  });

  it("trims padded slots on a copy, so it reaches shoppers once enabled", () => {
    const padded = {
      ...saved("post_purchase_funnel"),
      slot: ` ${POST_PURCHASE_SLOT}`,
      steps: [{ stepKey: "cup", heading: "Cup", variantId: "cup" }],
    };
    expect(offered(padded)).toBe("complete");
    const copy = duplicateBlock(padded, []);
    expect(copy["slot"]).toBe(POST_PURCHASE_SLOT);
    expect(offered({ ...copy, enabled: true })).toBe("offered");
    const upsell = { ...saved("upsell_offer"), slot: " after_items " };
    expect(duplicateBlock(upsell, [])["slot"]).toBe("after_items");
    // A slot someone chose is not swapped for the usual one.
    expect(duplicateBlock({ ...upsell, slot: " custom " }, [])["slot"]).toBe("custom");
  });

  it("repairs steps the runtime refuses on a copy, so enabling it works", () => {
    const step = { stepKey: "cup", heading: "Cup", variantId: "cup" };
    const legacy = {
      ...saved("post_purchase_funnel"),
      steps: [{ ...step, discountPercent: 1.5, timerSeconds: 10 }],
    };
    expect(offered(legacy)).toBe("invalid");
    const copy = duplicateBlock(legacy, []);
    expect(copy["steps"]).toEqual([step]);
    const enabled = buildBlockEntry(copy, { ...blockFormFromEntry(copy), enabled: true }, null);
    if (!enabled.ok) throw new Error(enabled.message);
    expect(offered(enabled.entry)).toBe("offered");
    // Valid values are kept, and the original is left alone.
    const valid = { ...step, discountPercent: 15, timerSeconds: 90 };
    expect(duplicateBlock({ ...legacy, steps: [valid] }, [])["steps"]).toEqual([valid]);
    expect(legacy.steps[0]).toMatchObject({ discountPercent: 1.5, timerSeconds: 10 });
  });

  it("only keeps unchanged legacy values on a published block", () => {
    const step = { stepKey: "cup", heading: "Cup", variantId: "cup" };
    const attempt = (change: Json, stepChange: Json, from: "published" | "draft") => {
      const entry = {
        ...saved("post_purchase_funnel"),
        ...change,
        steps: [{ ...step, ...stepChange }],
      };
      const form = { ...blockFormFromEntry(entry), displayOrder: "9" };
      const result = buildBlockEntry(entry, form, from === "published" ? entry : null);
      return result.ok ? "accepted" : result.message;
    };
    for (const [change, stepChange, message] of [
      [{}, { timerSeconds: 10 }, "Enter each timer in seconds as a whole number from 15 to 600."],
      [{}, { discountPercent: 1.5 }, "Enter each step discount as a whole number from 0 to 100."],
      [{}, { variantId: "v".repeat(257) }, "Keep a variant ID to 256 characters."],
      [
        { slot: "after_payment" },
        {},
        "Post-purchase funnels must use slot purchase.checkout.post-purchase.render.",
      ],
    ] as const) {
      expect(attempt(change, stepChange, "published")).toBe("accepted");
      expect(attempt(change, stepChange, "draft")).toBe(message);
    }
  });

  it("limits a step's variant ID to the 256 characters the runtime signs", () => {
    const [longest, tooLong] = ["v".repeat(256), "v".repeat(257)];
    const accepted = createStep(longest);
    if (!accepted.ok) throw new Error(accepted.message);
    expect(offered(accepted.entry, longest)).toBe("offered");
    expect(createStep(tooLong)).toEqual({
      ok: false,
      message: "Keep a variant ID to 256 characters.",
    });
    const [step] = accepted.entry["steps"] as Json[];
    const long = { ...accepted.entry, steps: [{ ...step, variantId: tooLong }] };
    expect(offered(long, tooLong)).toBe("complete");
    // A copy drops the ID when a ruleset can choose the product, and keeps a step's only one.
    const stepsOf = (change: Json) =>
      duplicateBlock({ ...long, steps: [{ ...step, variantId: tooLong, ...change }] }, [])["steps"];
    expect((stepsOf({ rulesetKey: "pairings" }) as Json[])[0]).not.toHaveProperty("variantId");
    expect(stepsOf({})).toMatchObject([{ variantId: tooLong }]);
  });

  it("keeps extra tier settings until the reward changes", () => {
    const tier = {
      thresholdCents: 5000,
      rewardType: "free_shipping",
      label: "Free shipping",
      discountCents: 500,
      giftVariantId: "mug",
    };
    const bar = { ...saved("smart_cart_progress_bar"), tiers: [tier] };
    const [row] = blockFormFromEntry(bar).tiers;
    const tierOf = (change: Partial<typeof newTier>, currencyCode = "EUR") =>
      (
        build(bar, {
          ...blockFormFromEntry(bar),
          currencyCode,
          tiers: [{ ...row!, ...change }],
        })["tiers"] as Json[]
      )[0];
    expect(tierOf({ label: "Ships free" })).toEqual({ ...tier, label: "Ships free" });
    expect(tierOf({ threshold: "60" })).toEqual({ ...tier, thresholdCents: 6000 });
    expect(tierOf({ rewardType: "percent_discount", discountPercent: "10" })).toEqual({
      thresholdCents: 5000,
      rewardType: "percent_discount",
      label: "Free shipping",
      discountPercent: 10,
    });
    // The hidden amount follows a new currency like the visible ones, or stops the save.
    expect(tierOf({}, "JPY")).toEqual({ ...tier, thresholdCents: 50, discountCents: 5 });
    const uneven = { ...bar, tiers: [{ ...tier, discountCents: 550 }] };
    expect(refused("smart_cart_progress_bar", { currencyCode: "JPY" }, uneven)).toContain(
      "has a saved amount off that JPY cannot express",
    );
    // A new tier in the same place takes nothing over.
    const replaced = { ...newTier, threshold: "50", label: "Free shipping" };
    expect(edited("smart_cart_progress_bar", { tiers: [replaced] })["tiers"]).toEqual([
      { thresholdCents: 5000, rewardType: "free_shipping", label: "Free shipping" },
    ]);
  });

  it("reads and writes amounts exactly in every precision", () => {
    for (const [currencyCode, threshold, thresholdCents] of [
      ["EUR", "70368744177664.01", 7036874417766401],
      ["JPY", "5000", 5000],
      ["KWD", "12.345", 12345],
    ] as const) {
      const tiers = [{ ...newTier, threshold, label: "Goal" }];
      const entry = build(undefined, fresh("smart_cart_progress_bar", { currencyCode, tiers }));
      expect(entry["tiers"]).toMatchObject([{ thresholdCents }]);
      const form = blockFormFromEntry(entry);
      expect(form.tiers[0]!.threshold).toBe(threshold);
      const [tier] = form.tiers;
      expect(build(entry, { ...form, tiers: [{ ...tier!, label: "New" }] })["tiers"]).toMatchObject(
        [{ thresholdCents, label: "New" }],
      );
    }
    const [first] = blockFormFromEntry(saved("smart_cart_progress_bar")).tiers;
    expect(
      barRefused({ currencyCode: "JPY", tiers: [{ ...first!, threshold: "50.5" }] }),
    ).toContain("without decimals");
    expect(barRefused({ tiers: [{ ...first!, threshold: "99999999999999.99" }] })).toContain(
      "above 0",
    );
    // A code the currency table does not know still opens.
    const unknown = blockFormFromEntry({
      ...saved("smart_cart_progress_bar"),
      currencyCode: "ZZZ",
    });
    expect(unknown.tiers[1]!.threshold).toBe("75.5");
  });

  it("duplicates into a disabled copy that cannot join a live test", () => {
    const original = structuredClone(saved("upsell_offer"));
    const copy = duplicateBlock(saved("upsell_offer"), ["pair", "pair-copy"]);
    const { experimentKey: _experiment, ...rest } = original;
    expect(copy).toEqual({ ...rest, key: "pair-copy-2", enabled: false });
    expect(saved("upsell_offer")).toEqual(original);
    for (const type of types) {
      const duplicate = duplicateBlock(saved(type), []);
      expect(BlockSchema.safeParse(duplicate).success, type).toBe(true);
      expect(duplicate["enabled"]).toBe(false);
    }
    expect(duplicateBlock(saved("control_holdout"), [])["experimentKey"]).toBe("checkout-pair");
  });
});

describe("block drafts", () => {
  const bar = saved("smart_cart_progress_bar");
  const tiers = [{ thresholdCents: 6000, rewardType: "free_shipping", label: "Free shipping" }];

  it("stages, applies and takes back out only what changed", () => {
    const entry = { ...saved("callout_banner"), title: "Edited" };
    const draft = draftOf([entry, saved("callout_banner")]);
    const applied = applyStagedDraft(base.profile, draft);
    expect(applied).toEqual(withBlock(entry));
    expect(revertStagedDraft(applied, draft, base.profile)).toEqual({
      ok: true,
      profile: base.profile,
    });
    const renamed = withBlock({ ...entry, key: "care" });
    (renamed["blocks"] as Json[]).find((block) => block["key"] === "care")!["key"] = "renamed";
    expect(revertStagedDraft(renamed, draft, base.profile)).toEqual({
      ok: false,
      unresolved: [{ domain: "blocks", key: "care", matches: 0 }],
    });
  });

  it("asks before reading drafted tier amounts in a new live currency", () => {
    const draft = draftOf([{ ...bar, tiers }, bar]);
    const live = moved({ ...bar, currencyCode: "JPY" });
    expect(conflictsOf(draft, live)).toEqual(["tiers"]);
    const kept = reconcileDraftWithBaseline(draft, live, { "blocks:progress:tiers": "draft" });
    if (kept.status !== "reapplicable") throw new Error("Unexpected conflict");
    expect(findBlock(applyStagedDraft(live.profile, kept.draft), "progress")).toMatchObject({
      currencyCode: "JPY",
      tiers,
    });
  });

  it("asks before reading live tier amounts in a drafted currency", () => {
    const live = moved({ ...bar, tiers });
    const currencyOnly = draftOf([{ ...bar, currencyCode: "GBP" }, bar]);
    expect(conflictsOf(currencyOnly, live)).toEqual(["currencyCode"]);
    const both = draftOf([
      {
        ...bar,
        currencyCode: "GBP",
        tiers: tiers.slice(0, 1).map((t) => ({ ...t, label: "Mine" })),
      },
      bar,
    ]);
    expect(conflictsOf(both, live)).toEqual(["tiers"]);
    expect(conflictsOf(both, live, { "blocks:progress:tiers": "live" })).toEqual(["currencyCode"]);
    expect(conflictsOf(both, live, { "blocks:progress:tiers": "draft" })).toEqual([]);
  });

  const [TIERS, CURRENCY, WHOLE] = ["tiers", "currencyCode", "*"].map(
    (name) => `blocks:progress:${name}`,
  ) as [string, string, string];
  it("settles a currency and its amounts together when both sides changed both", () => {
    const [mine, theirs] = [barIn("USD", 6000), barIn("JPY", 7000)];
    const draft = drafted(mine);
    const live = moved(theirs);
    for (const choices of [
      {},
      { [TIERS]: "draft" },
      { [TIERS]: "draft", [CURRENCY]: "live" },
      { [CURRENCY]: "live", [TIERS]: "draft" },
      { [TIERS]: "live", [CURRENCY]: "draft" },
      { [CURRENCY]: "draft", [TIERS]: "live" },
    ] as const)
      expect(conflictsOf(draft, live, choices)).toEqual(["*"]);
    expect(settled(draft, live, { [WHOLE]: "draft" })).toEqual(mine);
    expect(settled(draft, live, { [WHOLE]: "live" })).toEqual(theirs);
  });

  it("never keeps an amount in the other side's currency when only one part conflicts", () => {
    // Live changed the currency; the draft changed both.
    const both = drafted(barIn("USD", 6000));
    const yen = moved(barIn("JPY", 5000));
    expect(conflictsOf(both, yen)).toEqual(["currencyCode"]);
    expect(settled(both, yen, { [CURRENCY]: "draft" })).toEqual(barIn("USD", 6000));
    expect(conflictsOf(both, yen, { [CURRENCY]: "live" })).toEqual(["tiers"]);
    expect(conflictsOf(both, yen, { [CURRENCY]: "live", [TIERS]: "draft" })).toEqual(["*"]);
    expect(settled(both, yen, { [CURRENCY]: "live", [TIERS]: "live" })).toEqual(barIn("JPY", 5000));
    // Live changed the amounts; the draft changed the currency, alone or with them.
    const euros = moved(barIn("EUR", 7000));
    expect(conflictsOf(both, euros, { [TIERS]: "live", [CURRENCY]: "draft" })).toEqual(["*"]);
    expect(settled(both, euros, { [TIERS]: "live", [CURRENCY]: "live" })).toEqual(
      barIn("EUR", 7000),
    );
    const currencyOnly = drafted(barIn("USD", 5000));
    expect(conflictsOf(currencyOnly, euros)).toEqual(["currencyCode"]);
    expect(conflictsOf(currencyOnly, euros, { [CURRENCY]: "draft" })).toEqual(["*"]);
  });

  it("does not ask about a currency when only labels and percentages changed", () => {
    expect(settled(drafted(barIn("EUR", 5000, "Mine")), moved(barIn("JPY", 5000)))).toEqual(
      barIn("JPY", 5000, "Mine"),
    );
    expect(settled(drafted(barIn("GBP", 5000)), moved(barIn("EUR", 5000, "Theirs")))).toEqual(
      barIn("GBP", 5000, "Theirs"),
    );
    const [bundle] = bundles;
    const percentOnly = { parentVariantId: "set", title: "Set", discountPercent: 5 };
    expect(changed(bundles, [{ ...bundle, title: "New", maxBundlesPerOrder: 2 }])).toBe(false);
    expect(changed(undefined, [percentOnly])).toBe(false);
    expect(changed(bundles, [{ ...bundle, fixedBundlePriceCents: 1 }])).toBe(true);
    expect(changed(expand(100), expand(200))).toBe(true);
  });

  it("refuses to take out a draft when amounts typed since would change currency", () => {
    const stuck = {
      ok: false,
      unresolved: [
        { domain: "blocks", key: "progress", matches: 1, reason: "currency_dependency" },
      ],
    };
    // A loaded currency with an amount typed in it, and the other way around.
    expect(revert(barIn("GBP", 5000), barIn("GBP", 7500))).toEqual(stuck);
    expect(revert(barIn("EUR", 6000), barIn("GBP", 6000))).toEqual(stuck);
    expect(revert(barIn("EUR", 6000), barIn("GBP", 7500))).toEqual(stuck);
    expect(revert(barIn("GBP", 6000), barIn("GBP", 7500))).toEqual(stuck);
    // Putting the currency back settles it, and unrelated edits never get in the way.
    expect(revert(barIn("GBP", 5000), barIn("EUR", 7500))).toEqual(reverted(barIn("EUR", 7500)));
    expect(revert(barIn("EUR", 6000), barIn("EUR", 6000))).toEqual(reverted(euro));
    expect(revert(barIn("GBP", 5000), barIn("GBP", 5000, "Typed"))).toEqual(
      reverted(barIn("EUR", 5000, "Typed")),
    );
  });

  it("refuses a merge that leaves bundle prices without a currency", () => {
    const {
      cartTransformBundles: _bundles,
      currencyCode: _currency,
      ...plain
    } = saved("upsell_offer");
    const priced = { ...plain, currencyCode: "CAD" };
    const draft = draftOf([plain, priced]);
    expect(conflictsOf(draft, moved({ ...priced, heading: "Live" }))).toEqual([]);
    const live = moved({ ...priced, cartTransformBundles: bundles });
    expect(conflictsOf(draft, live)).toEqual(["currencyCode"]);
    // Dropping the currency anyway would leave the bundle prices without one.
    expect(conflictsOf(draft, live, { "blocks:pair:currencyCode": "draft" })).toEqual(["*"]);

    const repriced = [{ ...bundles[0], fixedBundlePriceCents: 4000 }];
    const amounts = draftOf([
      { ...saved("upsell_offer"), cartTransformBundles: repriced },
      saved("upsell_offer"),
    ]);
    expect(conflictsOf(amounts, moved({ ...saved("upsell_offer"), currencyCode: "EUR" }))).toEqual([
      "cartTransformBundles",
    ]);
  });

  it("asks about the whole block when its type changed", () => {
    const care = saved("callout_banner");
    const draft = draftOf([{ ...care, title: "Mine" }, care]);
    const holdout = { ...saved("control_holdout"), key: "care" };
    expect(conflictsOf(draft, moved(holdout))).toEqual(["*"]);
  });

  it("reads drafts stored before blocks and landing pages, and rejects damaged ones", () => {
    const promo = (sample.promoPlacements as unknown as Json[])[0]!;
    const draft = stageDomainEdit(
      null,
      "promos",
      base,
      createEdit({ ...promo, enabled: false }, promo),
    )!;
    const { surveys, blocks: _blocks, landingPages: _pages, ...promosOnly } = draft;
    expect(parseDraft(JSON.stringify(promosOnly))).toEqual(draft);
    expect(parseDraft(JSON.stringify({ ...promosOnly, surveys }))).toEqual(draft);
    for (const damaged of [null, [], "x"])
      for (const domain of ["blocks", "landingPages"])
        expect(parseDraft(JSON.stringify({ ...draft, [domain]: damaged }))).toBeNull();

    const valid = draftOf([{ ...bar, tiers }, bar]);
    expect(parseDraft(JSON.stringify(valid))).toEqual(valid);
    const { enabled: _enabled, ...noStatus } = bar;
    for (const entry of [noStatus, { ...bar, tiers: [] }, { ...bar, key: "other" }]) {
      const edit = { ...valid.blocks["progress"], entry };
      expect(parseDraft(JSON.stringify({ ...valid, blocks: { progress: edit } }))).toBeNull();
    }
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

const frame = ".preview-frame";
const preview = (entry: Json, from: Json = base.profile) =>
  mount(<BlockPreview entry={entry} profile={from} />);

describe("block preview", () => {
  it("uses a single known profile currency for the sample order only", async () => {
    const { currencyCode: _currency, ...entry } = saved("upsell_offer");
    await preview(entry, { blocks: [{ currencyCode: "USD" }] });
    expect(shown()).toContain("Sample cart subtotal (USD)");
    await enter("Sample cart subtotal", "92.00");
    expect(shown(frame)).toContain("$92.00");
    await preview(entry, { blocks: [{ currencyCode: "USD" }, { currencyCode: "JPY" }] });
    await enter("Sample cart subtotal", "92.00");
    expect(shown(frame)).toContain("9,200 minor units");
  });

  it.each([false, true])("prompts for a missing subtotal with comparison %s", async (compare) => {
    const { variantIds: _variants, currencyCode: _currency, ...entry } = saved("upsell_offer");
    await preview(entry, sample as unknown as Json);
    if (compare) await click("Compare devices");
    const scope = compare ? "dialog" : ".preview-scenarios";
    expect(shown(scope)).toContain("Sample cart subtotal");
    const cards = container.querySelectorAll(compare ? "dialog .preview-frame" : frame);
    expect(cards).toHaveLength(compare ? 2 : 1);
    for (const card of cards)
      expect(card.textContent).toContain("Enter a sample cart subtotal to see the products");
    await enter("Sample cart subtotal", "9200");
    for (const card of cards) {
      expect(card.textContent).toContain("linen-towel");
      expect(card.textContent).not.toContain("Enter a sample cart subtotal");
    }
  });

  it("keeps the currency and an empty subtotal in both device previews until re-entry", async () => {
    const { variantIds: _variants, ...entry } = saved("upsell_offer");
    await preview({ ...entry, currencyCode: "USD" }, sample as unknown as Json);
    await enter("Sample cart subtotal", "");
    await click("Compare devices");
    const label = "Sample cart subtotal (USD)";
    expect(shown("dialog")).toContain(label);
    expect(field(label)!.closest("dialog")).not.toBeNull();
    expect(field(label)!.value).toBe("");
    expect(field(label)!.parentElement!.textContent).toContain("$");
    const cards = container.querySelectorAll("dialog .preview-frame");
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.textContent).toContain("Enter a sample cart subtotal to see the products");
      expect(card.textContent).not.toMatch(/Total|coaster-set|linen-towel/);
    }
    await enter(label, "92");
    for (const card of cards) expect(card.textContent).toContain("linen-towel");
    await enter(label, "");
    for (const card of cards) expect(card.textContent).toContain("Enter a sample cart subtotal");
  });

  it("previews the rule-selected offer as the sample subtotal changes", async () => {
    const { variantIds: _variants, ...entry } = saved("upsell_offer");
    await preview(entry, sample as unknown as Json);
    await enter("Sample cart subtotal", "92");
    expect(shown(frame)).toContain("linen-towel");
    expect(shown(frame)).not.toContain("Sample product");
    await enter("Sample cart subtotal", "30");
    expect(shown(frame)).toContain("coaster-set");
    expect(shown(frame)).not.toContain("linen-towel");
  });

  it("draws every block type", async () => {
    await preview(saved("upsell_offer"));
    expect(shown()).toContain("Preview");
    expect(shown(frame)).toContain("Complete the set");
    expect(shown(frame)).toContain("Variant #42");
    expect(shown(frame)).toContain("Buy 2+: 10% off");
    expect(container.querySelectorAll(".preview-offer-card")).toHaveLength(2);

    await preview({ ...saved("smart_cart_cross_sell"), rulesetKey: "pairings" });
    expect(shown(frame)).toContain("No products for this sample cart.");
    expect(container.querySelectorAll(".preview-offer-card")).toHaveLength(0);
    expect(shown(frame)).not.toContain("Products chosen by Tableware pairings.");
    expect(shown(frame)).toContain("¥250 off each");
    expect(shown(frame)).toContain("Subscribe for repeat delivery");

    await preview(saved("callout_banner"));
    expect(shown(frame)).toContain("WarningStoneware care");
    await preview(saved("survey_card"));
    expect(shown(frame)).toContain("How did you first hear about Fieldwork Goods?");
    await preview({ ...saved("survey_card"), surveyKey: "gone" });
    expect(shown(frame)).toContain("No survey uses the key gone.");
    await preview(saved("control_holdout"));
    expect(shown(frame)).toContain("Quiet group");
    expect(shown(frame)).toContain("This group sees no offer.");
    await preview(saved("smart_cart_addon"));
    const addon = container.querySelector<HTMLButtonElement>(`${frame} [role=checkbox]`)!;
    expect(addon.getAttribute("aria-checked")).toBe("true");
    await act(async () => addon.click());
    expect(addon.getAttribute("aria-checked")).toBe("false");
    expect(shown(frame)).toContain("Shoppers can upgrade this to a subscription.");

    await preview(saved("post_purchase_funnel"));
    expect(shown(frame)).toContain("15% offOffer time left · 1:30");
    expect(field("Offer step")).toBeDefined();
    await enter("Offer step", "cups");
    expect(shown(frame)).toContain("Cups to match");
    expect(shown(frame)).toContain("Product chosen by Tableware pairings");

    await preview({});
    expect(shown(frame)).toContain("Fix the highlighted settings to see a preview.");
  });

  it("moves the progress bar with the subtotal, in the block's own currency", async () => {
    await preview(saved("smart_cart_progress_bar"));
    expect(field("Sample cart subtotal (EUR)")!.value).toBe("25");
    expect(shown(frame)).toContain("€25.00 to free shipping");
    expect(container.querySelector("progress")!.getAttribute("value")).toBe("2500");
    await enter("Sample cart subtotal", "80");
    expect(shown(frame)).toContain("Mug added");
    expect(shown(frame)).toContain("€20.00 away from 10%");
    await enter("Sample cart subtotal", "500");
    expect(shown(frame)).toContain("All rewards unlocked");
    await enter("Sample cart subtotal", "");
    expect(shown(frame)).toContain("Enter a sample subtotal");
    expect(shown()).not.toContain("$");
  });

  it("reads the sample subtotal exactly and survives half-typed amounts", async () => {
    await preview(barIn("EUR", 7036874417766402));
    await enter("Sample cart subtotal", "70368744177664.01");
    expect(shown(frame)).toContain("€0.01 to free shipping");
    expect(shown(frame)).not.toContain("All rewards unlocked");
    await enter("Sample cart subtotal", "70368744177664.02");
    expect(shown(frame)).toContain("All rewards unlocked");
    await preview(barIn("EUR", 5000));
    for (const typed of ["-5", "1e", "99999999999999999999"]) {
      await enter("Sample cart subtotal", typed);
      expect(shown(frame)).toContain("Enter a sample subtotal");
    }
  });

  it("never invents a currency for amounts without one", async () => {
    const { currencyCode: _currency, ...unpriced } = saved("smart_cart_cross_sell");
    await preview(unpriced);
    expect(shown(frame)).toContain("250 minor units off each");
    expect(shown()).not.toContain("$");
  });

  it("compares devices and says when a block is disabled", async () => {
    await preview({ ...saved("callout_banner"), enabled: false });
    expect(shown()).toContain("Shoppers will not see this block until you enable it.");
    await click("Compare devices");
    expect(
      [...container.querySelectorAll<HTMLElement>(`dialog.device-comparison ${frame}`)].map(
        (node) => node.dataset["device"],
      ),
    ).toEqual(["desktop", "mobile"]);
    const phone = container.querySelector<HTMLButtonElement>(
      "dialog.device-comparison .device-comparison-grid > div:first-child button:last-child",
    )!;
    expect(phone.textContent).toBe("Phone");
    await act(async () => phone.click());
    expect(
      container.querySelectorAll('dialog.device-comparison [data-device="mobile"]'),
    ).toHaveLength(2);
  });
});

const page = (over: Partial<Parameters<typeof BlocksWorkspace>[0]> = {}) => (
  <ConvertShell reportingConfigured workspaceConfigured>
    <BlocksWorkspace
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

describe("blocks workspace", () => {
  it("distinguishes shipping bars in the same place", async () => {
    const bars = ["summer", "winter"].map((key) => ({ ...euro, key }));
    await mount(page({ profile: { ...profile, blocks: bars } as typeof profile }));
    for (const bar of bars)
      expect(shown("tbody")).toMatch(new RegExp("Free shipping bar · [^·]+ · " + bar.key));
  });

  it("names a shipping bar and distinguishes single and multiple post-purchase offers", async () => {
    await mount(page());
    expect(shown()).toContain("Progress bar");
    expect(shown()).not.toContain("Free shipping bar");
    expect(shown()).toContain("Offers after payment");
    await mount(page({ profile: sample }));
    expect(shown()).toContain("Offer after payment");
  });

  it("selects a saved gift variant for a tier", async () => {
    await mount(page({ initialEditKey: String(full.smart_cart_progress_bar["key"]) }));
    expect(field("Gift product")).toBeInstanceOf(HTMLSelectElement);
    await enter("Gift product", "teapot");
    expect(field("Gift product")?.value).toBe("teapot");
  });
  it("keeps the previous survey name visible when the selection is cleared", async () => {
    await mount(page({ initialEditKey: "source" }));
    await enter("Survey", "");
    expect((field("Survey") as HTMLSelectElement).selectedOptions[0]?.textContent).toContain(
      "How did you first hear",
    );
    expect(button("Save draft").disabled).toBe(true);
  });
  it("shows a missing survey at the selector and prevents staging it", async () => {
    await mount(page({ profile: { ...profile, surveys: [] }, initialEditKey: "source" }));
    await enter("Display order", "2");
    expect(shown()).toContain("Choose an available survey.");
    expect(field("Survey")!.value).toBe("discovery");
    expect(button("Save draft").disabled).toBe(true);
  });
  it("edits, previews, stages and publishes without touching advanced settings", async () => {
    // A running experiment would keep its block at checkout.
    const paused = {
      ...profile,
      experiments: profile.experiments.map((test) => ({ ...test, status: "paused" as const })),
    };
    const applied = fakeApi({ ...base, profile: paused as Json });
    await mount(page({ profile: paused, initialEditKey: "pair" }));
    expect(shown("h1")).toBe("Complete the set");
    expect(container.querySelector('main a[href="/blocks"]')).not.toBeNull();
    expect(shown()).toContain("Unchanged advanced settings: bundles, custom line attributes");
    expect(button("Save draft").disabled).toBe(true);
    expect(button("Discard").disabled).toBe(true);
    await enter("Heading", "Finish the table");
    expect(shown(frame)).toContain("Finish the table");
    await enter("Currency", "");
    expect(shown('[role="alert"]')).toContain("Keep a 3-letter currency code.");
    expect(button("Save draft").disabled).toBe(true);
    await click("Discard");
    await enter("Location", "thank_you");
    expect(field("Placement slot")!.closest("details")?.open).toBe(false);
    expect(field("Placement slot")!.value).toBe("thank_you_after_details");
    await click("Save draft");
    expect(shown(".save-bar")).toContain("1 change not published yet");
    await click("Review changes");
    expect(
      [...container.querySelectorAll("dialog .changes strong")].map((node) => node.textContent),
    ).toEqual(expect.arrayContaining(["location", "Placement slot"]));
    expect(shown("dialog")).not.toContain("surface");
    await click("Publish 1 change");
    expect(findBlock(applied[0]!["profile"] as Json, "pair")).toEqual({
      ...saved("upsell_offer"),
      surface: "thank_you",
      slot: "thank_you_after_details",
    });
    expect(sessionStorage).toHaveLength(0);
  });

  it("shows conflicting amounts in each side's currency", async () => {
    const bar = saved("smart_cart_progress_bar");
    fakeApi(moved({ ...bar, currencyCode: "JPY" }));
    await mount(page({ initialEditKey: "progress" }));
    await enter("Cart threshold", "60");
    await click("Save draft");
    await click("Review changes");
    expect(shown("dialog h3")).toBe("Progress bar tiers");
    expect(shown("dialog")).toContain("Free shipping at ¥5,000 (Free shipping)");
    expect(shown("dialog")).toContain("Free shipping at ¥6,000 (Free shipping)");
    expect(shown("dialog")).not.toContain("$");
    await click("Keep my edit");
    expect(button("Publish 1 change").disabled).toBe(false);
  });

  it("shows both currencies and amounts side by side when both sides changed both", async () => {
    const bar = saved("smart_cart_progress_bar");
    const [first, ...rest] = bar["tiers"] as Json[];
    fakeApi(
      moved({ ...bar, currencyCode: "JPY", tiers: [{ ...first, thresholdCents: 7000 }, ...rest] }),
    );
    await mount(page({ initialEditKey: "progress" }));
    await enter("Currency", "USD");
    await enter("Cart threshold", "60");
    await click("Save draft");
    await click("Review changes");
    expect(shown("dialog h3")).toBe("Whole block");
    expect(shown('dialog [aria-label="Currency difference"]')).toContain("JPYYour draft valueUSD");
    expect(shown('dialog [aria-label="Progress bar tiers difference"]')).toMatch(
      /Free shipping at ¥7,000.*Your draft value.*Free shipping at \$60\.00/,
    );
  });

  it("names every difference when the whole block conflicts", async () => {
    fakeApi({
      version: 8,
      digest: D2,
      profile: withBlock({ ...saved("control_holdout"), key: "care" }),
    });
    await mount(page({ initialEditKey: "care" }));
    await enter("Title", "Mine");
    await click("Save draft");
    await click("Review changes");
    expect(shown("dialog h3")).toBe("Whole block");
    expect(shown('dialog [aria-label="Kind difference"]')).toContain(
      "Comparison groupYour draft valueCallout banner",
    );
    expect(shown('dialog [aria-label="Location difference"]')).toContain(
      "CheckoutYour draft valueOrder status page",
    );
    await click("Keep live value");
    expect(shown(".save-bar")).toContain("Nothing left to publish.");
  });

  it("starts each new type in its own location and refuses a taken key", async () => {
    await mount(page({ initialNew: true }));
    expect(shown("h1")).toBe("New block");
    expect(
      [...container.querySelectorAll('a[href="/blocks"]')].some(
        (link) => link.textContent === "Cancel",
      ),
    ).toBe(true);
    await enter("Placement slot", "custom");
    await enter("Kind", "smart_cart_progress_bar");
    expect(field("Location")!.value).toBe("cart");
    expect(field("Placement slot")!.value).toBe("before_total");
    // No currency is guessed, and the old type's preview does not linger.
    expect(shown('[role="alert"]')).toContain("Enter a 3-letter currency code");
    expect(shown(frame)).toContain("Fix the highlighted settings");
    await enter("Currency", "gbp");
    expect(shown(frame)).toContain("£25.00 to free shipping");
    await click("Add tier");
    expect(container.querySelectorAll('[role="group"][aria-label^="Tier"]')).toHaveLength(2);
    await click("Remove tier 2");
    await enter("Block key", "pair");
    expect(shown()).toContain("Key pair already exists. Choose another key.");
    await enter("Block key", "shipping-goal");
    await click("Save draft");
    expect(router.replace).toHaveBeenCalledWith("/blocks?edit=shipping-goal");
    expect(stagedDomainEdits(readStoredDraft(SCOPE), "blocks")[0]).toMatchObject({
      mode: "create",
      entry: { currencyCode: "GBP", enabled: true, tiers: [{ thresholdCents: 5000 }] },
    });
  });

  it("duplicates into the list without reopening the copy", async () => {
    await mount(page());
    await click("Duplicate pair");
    expect(router.push).toHaveBeenCalledWith("/blocks?edit=pair-copy");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "blocks");
    expect(edit).toMatchObject({ mode: "create", entry: { enabled: false } });
    expect(edit!.entry).not.toHaveProperty("experimentKey");
    await mount(page({ initialEditKey: "pair-copy" }));
    expect(shown("h1")).toBe("Complete the set · Checkout, after items · pair-copy");
    await mount(page());
    expect(router.push).toHaveBeenCalledOnce();
    expect(shown("main")).toContain("Draft changesCheckout, after items");
    expect(
      [...container.querySelectorAll('tbody td[data-phone="primary"] a')]
        .slice(0, 2)
        .map((a) => a.textContent),
    ).toEqual(["Complete the set", "Complete the set copy"]);
    await click("Remove draft of pair-copy");
    expect(container.querySelector(".save-bar")).toBeNull();
    expect(container.querySelector('[aria-label="Edit pair-copy"]')).toBeNull();
  });

  it.each([
    ["amount", barIn("EUR", 6000), barIn("JPY", 7000)],
    ["currency", barIn("JPY", 5000), barIn("EUR", 7000)],
  ])("copies a stale drafted %s as it was drafted", async (_name, mine, live) => {
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(drafted(mine)));
    const newer = moved(live);
    await mount(page({ ...newer, profile: newer.profile as unknown as typeof profile }));
    await click("Duplicate progress");
    const copy = stagedDomainEdits(readStoredDraft(SCOPE), "blocks").find(
      ({ key }) => key === "progress-copy",
    );
    expect(copy).toMatchObject({ mode: "create", baseEntry: null });
    expect(copy!.entry).toEqual({ ...mine, key: "progress-copy", enabled: false });
  });

  it("checks an unpublished block's saved values, but not a published one's", async () => {
    const legacy = {
      ...saved("post_purchase_funnel"),
      steps: [{ stepKey: "cup", heading: "Cup", variantId: "cup", timerSeconds: 10 }],
    };
    const store = withBlock(legacy) as unknown as typeof profile;
    await mount(page({ profile: store, initialEditKey: "final-offer" }));
    await enter("Step heading", "Mug");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(button("Save draft").disabled).toBe(false);

    const unpublished = draftOf([{ ...legacy, key: "mine", enabled: false }, null]);
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(unpublished));
    act(() => root.unmount());
    root = createRoot(container);
    await mount(page({ initialEditKey: "mine" }));
    await act(async () =>
      container.querySelector<HTMLInputElement>("form [type=checkbox]")!.click(),
    );
    expect(shown('[role="alert"]')).toContain("Enter each timer in seconds as a whole number");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Timer in seconds", "60");
    expect(button("Save draft").disabled).toBe(false);
  });

  it("explains an unknown key and links back", async () => {
    await mount(page({ initialEditKey: "nope" }));
    expect(shown("main")).toContain("This block is unavailable");
    expect(container.querySelector('[data-slot="empty-state"] a[href="/blocks"]')).not.toBeNull();
  });

  it("edits one_click_order_amend on Thank-You upsells and strips mode off Checkout", async () => {
    const tyEntry = build(
      undefined,
      fresh("upsell_offer", {
        key: "ty-one-click",
        surface: "thank_you",
        slot: "thank_you_after_details",
        mode: "one_click_order_amend",
      }),
    );
    expect(tyEntry["mode"]).toBe("one_click_order_amend");
    expect(blockFormFromEntry(tyEntry).mode).toBe("one_click_order_amend");

    const movedToCheckout = build(tyEntry, {
      ...blockFormFromEntry(tyEntry),
      surface: "checkout",
      slot: "after_items",
    });
    expect(movedToCheckout).not.toHaveProperty("mode");

    await mount(page({ initialNew: true }));
    expect(field("When a shopper accepts")).toBeUndefined();
    await enter("Location", "thank_you");
    expect(field("When a shopper accepts")).toBeDefined();
    await enter("When a shopper accepts", "one_click_order_amend");
    expect(shown("form")).toContain("Accepting adds the product to the order they just placed.");
    await enter("Location", "checkout");
    expect(field("When a shopper accepts")).toBeUndefined();
    expect(shown("form")).not.toContain(
      "Accepting adds the product to the order they just placed.",
    );
    await enter("Location", "thank_you");
    expect(field("When a shopper accepts")!.value).toBe("new_checkout");
    await enter("When a shopper accepts", "one_click_order_amend");
    expect(shown("form")).toContain("Accepting adds the product to the order they just placed.");
    await enter("Block key", "ty-one-click-ui");
    await click("Save draft");
    expect(stagedDomainEdits(readStoredDraft(SCOPE), "blocks")[0]).toMatchObject({
      mode: "create",
      entry: {
        key: "ty-one-click-ui",
        surface: "thank_you",
        slot: "thank_you_after_details",
        mode: "one_click_order_amend",
      },
    });
  });
});

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const source = () => container.querySelector<HTMLTextAreaElement>("#profile")!;
describe("configuration handoff for blocks", () => {
  it.each([
    [
      "an amount after a loaded currency",
      { currencyCode: "GBP" },
      '"thresholdCents": 5000',
      '"thresholdCents": 7500',
    ],
    [
      "a currency after a loaded amount",
      { threshold: 6000 },
      '"currencyCode": "EUR"',
      '"currencyCode": "GBP"',
    ],
  ])("keeps Apply off when Discard would reprice %s", async (_name, change, before, after) => {
    fakeApi(base);
    const bar = saved("smart_cart_progress_bar");
    const [first, ...rest] = bar["tiers"] as Json[];
    const entry =
      "threshold" in change
        ? { ...bar, tiers: [{ ...first, thresholdCents: change.threshold }, ...rest] }
        : { ...bar, ...change };
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draftOf([entry, bar])));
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
    const original = source().value;
    await click("Load draft changes");
    await settle();
    expect(source().value).toContain(before);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        source(),
        source().value.replace(before, after),
      );
      source().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Discard all");
    expect(shown('[role="alert"]')).toContain(
      "Source JSON changed amounts or currency on block progress after loading draft changes.",
    );
    expect(shown('[role="alert"]')).not.toContain("another key");
    await click("Review changes");
    await settle();
    expect(button("Publish").disabled).toBe(true);
    await click("Restore Source JSON to before load");
    await settle();
    expect(source().value).toBe(original);
    expect(container.querySelector(".staged-banner")).toBeNull();
  });

  it("keeps the staged plan separate from invalid source and can restore without discarding", async () => {
    fakeApi(base);
    const care = saved("callout_banner");
    sessionStorage.setItem(
      draftStorageKey(SCOPE),
      JSON.stringify(draftOf([{ ...care, title: "Edited title" }, care])),
    );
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
    expect(shown(".staged-banner")).toContain("You have 1 draft change from Blocks.");
    const before = source().value;
    await click("Load draft changes");
    await settle();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        source(),
        "{",
      );
      source().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Validate");
    await settle();
    expect(shown(".publish-plan-row")).toContain("Edited title");
    expect(source().closest("details")?.open).toBe(true);
    expect(shown(".source-correction").match(/Source settings/g)).toHaveLength(1);
    expect(shown(".source-correction")).toContain("Enter valid JSON.");
    expect(source().closest("details")?.querySelector("summary")?.textContent).toBe(
      "For developers",
    );
    expect(button("Publish 1 change").disabled).toBe(true);
    expect(button("Load draft changes").disabled).toBe(true);
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await click("Restore before load");
    expect(source().value).toBe("{");
    await click("Restore before load");
    await settle();
    expect(source().value).toBe(before);
    expect(shown(".staged-banner")).toContain("1 draft change");
  });

  it("keeps Apply off when a loaded block was renamed before Discard", async () => {
    fakeApi(base);
    const care = saved("callout_banner");
    sessionStorage.setItem(
      draftStorageKey(SCOPE),
      JSON.stringify(draftOf([{ ...care, title: "Edited title" }, care])),
    );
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
    expect(shown(".staged-banner")).toContain("You have 1 draft change from Blocks.");
    const before = source().value;
    await click("Load draft changes");
    await settle();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        source(),
        source().value.replace('"key": "care"', '"key": "renamed"'),
      );
      source().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Discard all");
    expect(shown('[role="alert"]')).toContain("Source JSON no longer has block care.");
    await click("Review changes");
    await settle();
    expect(shown()).toContain("Publish is off until the discarded block changes are removed.");
    expect(button("Publish").disabled).toBe(true);
    await click("Restore Source JSON to before load");
    await settle();
    expect(source().value).toBe(before);
    expect(container.querySelector(".staged-banner")).toBeNull();
  });
});

describe("Shopify setup", () => {
  const block = (type: BlockType, key: string): Json => ({ ...full[type], key });
  const withBlocks = (...blocks: Json[]) =>
    page({ profile: { ...profile, blocks: blocks.map((block) => BlockSchema.parse(block)) } });

  async function openSetup() {
    await click("Show blocks in your store");
    const details = document.querySelector<HTMLDetailsElement>("#shopify-setup");
    expect(details?.open).toBe(false);
    await act(async () => details?.querySelector("summary")?.click());
    expect(details?.open).toBe(true);
  }

  it("shows the workspace ID and each saved slot the checkout extension draws", async () => {
    await mount(
      withBlocks(
        block("callout_banner", "care"),
        { ...block("callout_banner", "care-two"), displayOrder: 5 },
        { ...block("callout_banner", "hidden"), slot: "order_status_hidden", enabled: false },
        block("smart_cart_progress_bar", "progress"),
      ),
    );
    await openSetup();
    const values = [...document.querySelectorAll<HTMLInputElement>("#shopify-setup input")].map(
      (n) => n.value,
    );
    expect(values).toEqual([STORE]);
    expect(document.querySelector("#shopify-setup details")).toBeNull();
    expect(document.querySelector('[aria-label^="Copy Order status"]')).toBeTruthy();
  });

  it("copies the exact ID, and says so when the browser refuses", async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValueOnce();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await mount(withBlocks(block("upsell_offer", "pair")));
    await openSetup();
    const panel = document.querySelector("#shopify-setup");
    const copy = panel?.querySelector<HTMLButtonElement>(
      '[aria-label="Copy Archway workspace ID"]',
    );
    await act(async () => copy?.click());
    expect(writeText).toHaveBeenCalledWith(STORE);
    expect(panel?.textContent).toContain("Copied");
    expect(panel?.textContent).toContain("Checkout placement ID");
    expect(panel?.querySelectorAll("button")).toHaveLength(1);
    writeText.mockRejectedValueOnce(new Error("denied"));
    await act(async () => copy?.click());
    expect(panel?.textContent).toContain("Clipboard unavailable. Select the value and copy it.");
  });

  it("stays hidden for sample data and for stores with only cart blocks", async () => {
    await mount(withBlocks(block("smart_cart_progress_bar", "progress")));
    expect(shown()).not.toContain("Show blocks in your store");
    await mount(page({ source: "sample", tenantId: undefined }));
    expect(shown()).not.toContain("Show blocks in your store");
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
  for (const query of [{}, { edit: "pair" }, { new: "1" }]) {
    const html = render(await Blocks({ searchParams: Promise.resolve(query) }));
    expect(html).toContain('role="alert"');
    expect(html).not.toMatch(/Sample data|Complete the set|New block|<form/);
  }
});

it("selects configured variants and keeps manual IDs reachable", async () => {
  await mount(page({ initialNew: true }));
  const select = field("Featured products") as HTMLSelectElement;
  expect(select?.tagName).toBe("SELECT");
  const id = [...select.options].find((o) => o.value === "linen-towel")!.value;
  await enter("Featured products", id);
  expect(shown(".preview-frame")).toContain(id);
  await enter("Featured products", ":manual:");
  expect(field("Variant IDs")!.value).toBe(id);
  await enter("Variant IDs", "one,two,three,four");
  expect(button("Save draft").disabled).toBe(true);
});
