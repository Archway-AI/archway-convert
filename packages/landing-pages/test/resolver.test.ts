import { readFileSync } from "node:fs";
import { ConvertProfileSchema, type ProfileExperiment } from "@archwayai/convert-config/schema";
import { expect, it, vi } from "vitest";
import {
  resolveLandingPage,
  routeLandingPage,
  createMemoryStorefrontResolver,
  cartLinesAdd,
  cartAttributesUpdate,
} from "../src/index.ts";

const profile = ConvertProfileSchema.parse(
  JSON.parse(
    readFileSync(
      new URL("../../../examples/merchant-pilot.convert-profile.json", import.meta.url),
      "utf8",
    ),
  ),
);
const page = profile.landingPages.find((p) => p.key === "lp_personalized_storybook_gift")!;
const price = { currencyCode: "USD", amount: "18.99" };
const storefront = createMemoryStorefrontResolver(
  [3, 4, 5].map((n) => ({
    id: "gid://shopify/ProductVariant/100000000" + n,
    title: "Edition " + n,
    availableForSale: true,
    price,
    product: { id: "p", title: "Book", handle: "book", tags: [] },
    sellingPlanAllocations: {
      nodes: [
        {
          sellingPlan: { id: "gid://shopify/SellingPlan/5000001" },
          priceAdjustments: [{ price: { ...price, amount: "15.00" } }],
        },
      ],
    },
  })),
);
const context = {
  cart: { currencyCode: "USD", subtotalCents: 0, lines: [] },
  countryCode: "ca",
  utm: { utm_source: "meta" },
};
const source =
  '---\ntitle: Collection\n---\n# Gifts\n\n<OfferSlot slotKey="hero_primary_offer" />\n\n<OfferSlot slotKey="bundle_secondary_offer" />';
const input = { profile, slug: page.slug, context, storefront, loadDocument: async () => source };
it("resolves the pilot profile from CMS refs through both checkout mutations", async () => {
  const loadDocument = vi.fn(input.loadDocument);
  const result = await resolveLandingPage({ ...input, loadDocument });
  expect(loadDocument).toHaveBeenCalledWith({
    cmsDocumentRef: page.cmsDocumentRef,
    mdxBlocksRef: page.mdxBlocksRef,
  });
  expect(result?.content.source).toBe(source);
  expect(result?.content.slots).toMatchObject([
    { blockIndex: 1, offer: { badge: "Most Gifted", priceCents: 1899 } },
    { blockIndex: 2, offer: { badge: "Best Value", priceCents: 1500 } },
  ]);
  expect(result?.crossSells).toMatchObject([
    { badge: "Top Pick", priceCents: 1899, variantId: "gid://shopify/ProductVariant/1000000004" },
    { badge: "Top Pick", variantId: "gid://shopify/ProductVariant/1000000005" },
  ]);
  expect(cartLinesAdd("cart", [{ offer: result!.offers[1]! }]).variables.lines[0]).toMatchObject({
    sellingPlanId: "gid://shopify/SellingPlan/5000001",
    merchandiseId: "gid://shopify/ProductVariant/1000000004",
  });
  expect(cartAttributesUpdate("cart", result!.attribution).variables.attributes).toContainEqual({
    key: "_archway_utm_source",
    value: "meta",
  });
});
it("does no I/O for unknown, disabled or ineligible pages", async () => {
  const blocked = {
    ...input,
    loadDocument: vi.fn(input.loadDocument),
    storefront: { resolve: vi.fn(async () => []) },
  };
  for (const override of [
    { slug: "missing" },
    { context: { ...context, countryCode: "DE" } },
    { profile: { ...profile, landingPages: [{ ...page, enabled: false }] } },
  ]) {
    expect(await resolveLandingPage({ ...blocked, ...override })).toBeNull();
  }
  expect(blocked.loadDocument).not.toHaveBeenCalled();
  expect(blocked.storefront.resolve).not.toHaveBeenCalled();
});
const experiment: ProfileExperiment = {
  key: "split",
  name: "Split",
  surface: "landing_page",
  slot: "hero",
  status: "running",
  variants: [
    { variantKey: "control_holdout", weight: 50, isHoldout: true },
    { variantKey: "new", weight: 50, isHoldout: false },
  ],
};
function split(changes: Partial<ProfileExperiment> = {}) {
  return {
    ...input,
    profile: {
      ...profile,
      landingPages: [{ ...page, experimentKey: "split" }],
      experiments: [{ ...experiment, ...changes }],
    },
    identity: {
      tenantId: "tenant",
      tenantSecret: "test-only-tenant-secret",
      subjectToken: "session",
    },
  };
}
it("routes repeat visits to the same variant and attributes it", async () => {
  const request = split();
  const first = await resolveLandingPage(request);
  expect(first?.assignment?.assigned).toBe(true);
  expect((await resolveLandingPage(request))?.assignment).toEqual(first?.assignment);
  expect(first?.attribution.checkout_experiments.split).toBe(
    first?.assignment?.assigned && first.assignment.variantKey,
  );
});
it("keeps holdout content and attribution but withholds static and dynamic offers", async () => {
  const request = split({ status: "concluded", winnerVariantKey: "control_holdout" });
  const result = await resolveLandingPage({
    ...request,
    storefront: {
      resolve: async () => {
        throw Error("unexpected fetch");
      },
    },
  });
  expect(result).toMatchObject({
    content: { source, slots: [] },
    offers: [],
    crossSells: [],
    attribution: { checkout_experiments: { split: "control_holdout" } },
  });
});
it("routes to the concluded winner document and skips paused experiments", async () => {
  const loadDocument = vi.fn(input.loadDocument);
  const result = await resolveLandingPage({
    ...split({ status: "concluded", winnerVariantKey: "new" }),
    loadDocument,
  });
  expect(loadDocument).toHaveBeenCalledWith(expect.objectContaining({ variantKey: "new" }));
  expect(result?.offers).toHaveLength(2);
  expect(
    (await resolveLandingPage(split({ status: "paused" })))?.attribution.checkout_experiments,
  ).toEqual({});
});

it("marks a control block as a holdout even when the variant flag defaults to false", async () => {
  const block = profile.blocks.find((b) => b.blockType === "control_holdout")!;
  const result = await resolveLandingPage(
    split({
      variants: [{ variantKey: "control", blockKey: block.key, isHoldout: false, weight: 100 }],
    }),
  );
  expect(result?.assignment).toMatchObject({ isHoldout: true, blockKey: block.key });
  expect(result?.offers).toEqual([]);
});

it("attributes an approved campaign independently of page targeting", async () => {
  const request = {
    ...input,
    attributionAllowlist: { utmCampaigns: ["winter"] },
    context: { ...context, utm: { utm_source: "meta", utm_campaign: "winter" } },
  };
  const result = await resolveLandingPage(request);
  expect(result?.attribution.attributes).toEqual(
    expect.arrayContaining([
      { key: "_archway_utm_source", value: "meta" },
      { key: "_archway_utm_campaign", value: "winter" },
    ]),
  );
  const other = await resolveLandingPage({
    ...request,
    context: { ...context, utm: { utm_source: "meta", utm_campaign: "other" } },
  });
  expect(other?.attribution.attributes.map((a) => a.key)).not.toContain("_archway_utm_campaign");
  expect(other?.offers).toHaveLength(2);
});

it("rejects missing experiments and experiments for another surface", () => {
  expect(() => routeLandingPage(split({ key: "other" }))).toThrow(/split/);
  expect(() => routeLandingPage(split({ surface: "thank_you" }))).toThrow(/landing_page/);
});

it.each(["draft", "paused", "archived"] as const)(
  "skips bucketing for %s experiments with or without identity",
  (status) => {
    const request = split({ status, variants: [] });
    for (const identity of [undefined, request.identity]) {
      expect(routeLandingPage({ ...request, identity })?.assignment).toEqual({
        assigned: false,
        experimentId: "split",
        status,
        reason: "experiment_not_running",
      });
    }
  },
);

it("rejects a concluded experiment with an unknown winner", () => {
  expect(() =>
    routeLandingPage(split({ status: "concluded", winnerVariantKey: "missing" })),
  ).toThrow(/winner_not_found/);
});

it("keeps merchant slot keys separate from ranked cross-sells", async () => {
  const binding = { ...page.offerBindings[0]!, slotKey: "cross-sell:0" };
  const result = await resolveLandingPage({
    ...input,
    profile: { ...profile, landingPages: [{ ...page, offerBindings: [binding] }] },
  });
  expect(result?.offers).toMatchObject([binding]);
  expect(result?.crossSells).toHaveLength(2);
  for (const offer of result!.crossSells) {
    expect(offer).not.toHaveProperty("slotKey");
    expect(offer.sourceRuleId).toBeTruthy();
  }
});
