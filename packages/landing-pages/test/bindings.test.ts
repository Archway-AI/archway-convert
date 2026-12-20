import { expect, it } from "vitest";
import {
  resolveLandingPage,
  resolveLandingPageFlowBinding,
  type LandingPageRequest,
} from "../src/resolver.ts";
import { createMemoryStorefrontResolver, type AttributeBinding } from "../src/storefront.ts";
import { cartLinesAdd } from "../src/attribution.ts";

const flowBindings = [
  { slotKey: "hero", configuratorFlowKey: "standard" },
  { slotKey: "hero", variantKey: "b", configuratorFlowKey: "custom", presetKey: "blue" },
];

function request(attributeBinding: AttributeBinding) {
  const profile: LandingPageRequest["profile"] = {
    schemaVersion: "1.0.0",
    host: { adapter: "commerce", deployment: "local", apiVersion: "2026-10", scopes: [] },
    surveys: [],
    rulesets: [],
    blocks: [],
    experiments: [
      {
        key: "split",
        name: "Offer",
        surface: "landing_page",
        slot: "hero",
        status: "running",
        variants: [{ variantKey: "b", weight: 100, isHoldout: false }],
      },
    ],
    landingPages: [
      {
        key: "lp",
        slug: "offers",
        title: "Offers",
        cmsDocumentRef: "doc",
        enabled: true,
        targeting: { utmCampaigns: ["summer"] },
        experimentKey: "split",
        flowBindings,
        offerBindings: [
          {
            slotKey: "hero",
            variantId: "v",
            customAttributes: [{ key: "size", value: "small" }],
            attributeBinding,
          },
        ],
      },
    ],
  };
  return {
    profile,
    slug: "offers",
    identity: {
      tenantId: "tenant",
      tenantSecret: "test-only-tenant-secret",
      subjectToken: "visitor",
    },
    context: {
      utm: { utm_campaign: "summer", utm_term: "unapproved" },
      cart: {
        currencyCode: "USD",
        subtotalCents: 100,
        lines: [
          {
            lineId: "1",
            productId: "item",
            variantId: "red",
            quantity: 1,
            unitPriceCents: 100,
            attributes: [
              { key: "color", value: "red" },
              { key: "size", value: "large" },
              { key: "extra", value: "unrelated" },
            ],
          },
          {
            lineId: "2",
            productId: "item",
            variantId: "matte",
            quantity: 1,
            unitPriceCents: 100,
            attributes: [{ key: "finish", value: "matte" }],
          },
        ],
      },
    },
    loadDocument: async () => '<OfferSlot slotKey="hero" />',
    storefront: createMemoryStorefrontResolver([
      {
        id: "v",
        title: "Item",
        availableForSale: true,
        price: { amount: "1", currencyCode: "USD" },
        product: { id: "p", title: "Item", handle: "item", tags: [] },
      },
    ]),
  };
}

it("routes the assigned variant before the default and isolates slots", () => {
  expect(resolveLandingPageFlowBinding(flowBindings, "hero", "b")).toEqual(flowBindings[1]);
  expect(resolveLandingPageFlowBinding(flowBindings, "hero", "a")).toEqual(flowBindings[0]);
  expect(resolveLandingPageFlowBinding(flowBindings, "other", "b")).toBeUndefined();
  expect(() =>
    resolveLandingPageFlowBinding([...flowBindings, ...flowBindings], "hero", "b"),
  ).toThrow(/duplicate/i);
});

it("preserves static attributes and only inherits named keys from one cart line", async () => {
  const staticPage = await resolveLandingPage(request({ mode: "static", requiredKeys: ["size"] }));
  expect(staticPage?.offers[0]?.action).toEqual({ type: "add" });
  const inherited = await resolveLandingPage(
    request({
      mode: "inherit_from_cart",
      requiredKeys: ["size", "color"],
      optionalKeys: ["finish"],
    }),
  );
  const offer = inherited!.content.slots[0]!.offer;
  expect(cartLinesAdd("cart", [{ offer }]).variables.lines[0]?.attributes).toEqual([
    { key: "size", value: "small" },
    { key: "color", value: "red" },
  ]);
});

it("withholds incomplete offers or reports a missing requirement", async () => {
  const hidden = await resolveLandingPage(
    request({ mode: "inherit_from_cart", requiredKeys: ["color", "finish"] }),
  );
  expect(hidden?.offers).toEqual([]);
  expect(hidden?.content.unboundSlotBlockIndices).toEqual([0]);
  await expect(
    resolveLandingPage(
      request({ mode: "static", requiredKeys: ["color"], missingPolicy: "error" }),
    ),
  ).rejects.toThrow(/color/);
});

it.each([
  { mode: "requires_configuration", configuratorFlowKey: "default" },
  { mode: "inherit_from_cart", requiredKeys: ["missing"], missingPolicy: "configure" },
] as const)(
  "routes $mode through the variant flow with only approved attribution",
  async (binding) => {
    const result = await resolveLandingPage(request(binding));
    const offer = result!.offers[0]!;
    expect(offer.action).toEqual({
      type: "configure",
      configuratorFlowKey: "custom",
      presetKey: "blue",
      attribution: {
        lpKey: "lp",
        experimentKey: "split",
        variantKey: "b",
        utm: { utm_campaign: "summer" },
      },
    });
    expect(result?.content.slots[0]?.offer).toBe(offer);
    expect(() => cartLinesAdd("cart", [{ offer }])).toThrow();
  },
);

it("uses an inline configurator and rejects missing routing", async () => {
  const input = request({
    mode: "requires_configuration",
    configuratorFlowKey: "inline",
    presetKey: "basic",
  });
  input.profile.landingPages[0]!.flowBindings = [];
  expect((await resolveLandingPage(input))?.offers[0]?.action).toMatchObject({
    type: "configure",
    configuratorFlowKey: "inline",
    presetKey: "basic",
  });
  const invalid = request({ mode: "requires_configuration" });
  invalid.profile.landingPages[0]!.flowBindings = [];
  await expect(resolveLandingPage(invalid)).rejects.toThrow(/flow/i);
});

it("rejects invalid routes and withholds offers with unsafe inherited values", async () => {
  expect(() =>
    resolveLandingPageFlowBinding(
      [{ slotKey: "hero", configuratorFlowKey: "../../redirect" }],
      "hero",
    ),
  ).toThrow();
  const input = request({ mode: "inherit_from_cart", requiredKeys: ["color"] });
  input.context.cart.lines[0]!.attributes[0]!.value = "<script>";
  expect((await resolveLandingPage(input))?.offers).toEqual([]);
});

it("rejects unresolved bindings before building a cart mutation", () => {
  const input = request({ mode: "requires_configuration" });
  const offer = input.profile.landingPages[0]!.offerBindings[0]!;
  expect(() => cartLinesAdd("cart", [{ offer }])).toThrow();
});
