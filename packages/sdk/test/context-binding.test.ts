import { expect, it } from "vitest";
import {
  resolveOfferAction,
  resolveFlowBinding,
  buildConfiguratorStartedEvent,
  buildConfiguratorCompletedEvent,
  resolveCrossSellOffers,
  buildCrossSellLine,
  buildAddonToggleMutation,
  resolveAddonAvailability,
} from "../src/core/index.js";

const base = {
  lineId: "one",
  productId: "parent",
  variantId: "v",
  quantity: 1,
  unitPriceCents: 1200,
  tags: ["configured"],
};
const style = { key: "style", value: "large" };
const privateField = { key: "note", value: "private text" };
const incomplete = { ...base, attributes: [{ key: "design", value: " " }, style] };
const complete = {
  ...base,
  lineId: "two",
  attributes: [{ key: "design", value: "d1" }, style, privateField],
};
const cart = { lines: [incomplete, complete] };
const binding = {
  mode: "inherit_from_cart",
  requiredKeys: ["design"],
  optionalKeys: ["style"],
  keyRemap: { design: "copy" },
  sourceProductIds: ["parent"],
  sourceTags: ["configured"],
} as const;
const offer = { variantId: "extra", attributeBinding: binding };
const missing = { kind: "hidden", reason: "missing_required_attributes" };
const experiment = { experimentId: "layout", variantKey: "b" };
const launch = {
  mode: "requires_configuration",
  configuratorFlowKey: "create",
  presetKey: "small",
  prefillAttributes: [privateField],
} as const;

it("copies only allowed values from the first complete active source", () => {
  const staticAttributes = [{ key: "extra", value: "yes" }];
  expect(
    resolveOfferAction({ ...offer, attributeBinding: { ...binding, staticAttributes } }, cart, {
      quantity: 3,
    }),
  ).toEqual({
    kind: "direct_add",
    variantId: "extra",
    quantity: 3,
    attributes: [...staticAttributes, { key: "copy", value: "d1" }, style],
  });
  expect(
    resolveOfferAction(offer, {
      lines: [
        { ...complete, quantity: 0 },
        { ...complete, tags: [] },
        { ...complete, productId: "different" },
      ],
    }),
  ).toEqual(missing);
  expect(
    resolveOfferAction(
      { ...offer, attributeBinding: { ...binding, requiredKeys: ["design", "style"] } },
      { lines: [incomplete, { ...complete, attributes: [complete.attributes[0]!] }] },
    ),
  ).toEqual(missing);
  expect(resolveOfferAction({ ...offer, variantId: "v" }, cart)).toEqual({
    kind: "hidden",
    reason: "already_in_cart",
  });
  expect(() => resolveOfferAction(offer, cart, { quantity: 1.5 })).toThrow(RangeError);
});

it("keeps trigger and primary selection scoped even with another valid source", () => {
  for (const sourceStrategy of ["primary_line", "trigger_line"] as const) {
    const scoped = { ...offer, attributeBinding: { ...binding, sourceStrategy } };
    expect(resolveOfferAction(scoped, cart)).toEqual(missing);
    expect(
      resolveOfferAction(scoped, cart, { triggerLineId: "two", primaryLineId: "two" }).kind,
    ).toBe("direct_add");
  }
});

it("requires an explicit usable fallback and never emits a blank personalized line", () => {
  const empty = { lines: [] };
  for (const missingPolicy of ["hide", "launch_configurator", "fallback_static"] as const)
    expect(
      resolveOfferAction({ ...offer, attributeBinding: { ...binding, missingPolicy } }, empty),
    ).toEqual(missing);
  const attributes = [style];
  for (const attributeBinding of [
    { ...binding, missingPolicy: "fallback_static", staticAttributes: attributes },
    { mode: "static", attributes },
  ] as const)
    expect(resolveOfferAction({ ...offer, attributeBinding }, empty)).toMatchObject({
      kind: "direct_add",
      attributes,
    });
  expect(
    resolveOfferAction(
      {
        ...offer,
        attributeBinding: {
          ...binding,
          missingPolicy: "launch_configurator",
          configuratorFlowKey: "create",
        },
      },
      { lines: [incomplete] },
    ),
  ).toMatchObject({
    kind: "launch_configurator",
    intent: { sourceLineId: "one", prefillAttributes: [style] },
  });
});

it("routes only matching assignments and projects funnel events onto IDs and keys", () => {
  const route = { configuratorFlowKey: "create", entryRoute: "/start", returnToCart: true };
  const flows = { experimentId: "layout", variants: { b: route } };
  expect(resolveFlowBinding(flows, experiment)).toEqual(route);
  for (const assignment of [
    null,
    { assigned: false } as const,
    { ...experiment, isHoldout: true },
    { ...experiment, experimentId: "other" },
    { ...experiment, variantKey: "constructor" },
  ])
    expect(resolveFlowBinding(flows, assignment)).toBeNull();
  const result = resolveOfferAction({ ...offer, productId: "p", attributeBinding: launch }, cart, {
    triggerLineId: "two",
    experiment,
    returnContext: "/private",
    quantity: 2,
    bundleKey: "box",
  });
  if (result.kind !== "launch_configurator") throw new Error("Expected configurator");
  expect(result.intent).toMatchObject({
    quantity: 2,
    bundleKey: "box",
    experiment,
    returnContext: "/private",
    prefillAttributes: [privateField],
  });
  for (const builder of [buildConfiguratorStartedEvent, buildConfiguratorCompletedEvent]) {
    expect(builder(result.intent)).toEqual({
      event:
        builder === buildConfiguratorStartedEvent
          ? "configurator_started"
          : "configurator_completed",
      configuratorFlowKey: "create",
      presetKey: "small",
      sourceLineId: "two",
      variantId: "extra",
      productId: "p",
      bundleKey: "box",
      ...experiment,
    });
  }
});

it("filters hidden offers before ranking limits and protects legacy direct builders", () => {
  const candidate = {
    variantId: "extra",
    actionType: "static_variants",
    score: 1,
    sourceRuleId: "r",
    customAttributes: [],
  } as const;
  const next = { ...candidate, variantId: "next" };
  expect(
    resolveCrossSellOffers({
      candidates: [candidate, next],
      cart: { lines: [] },
      maxItems: 1,
      attributeBindings: { extra: binding },
    }),
  ).toEqual([next]);
  expect(() => buildCrossSellLine({ ...candidate, attributeBinding: launch })).toThrow();
  expect(
    buildCrossSellLine({ ...candidate, attributeBinding: binding }, 1, undefined, cart).attributes,
  ).toEqual([{ key: "copy", value: "d1" }, style]);
});

it("scopes add-on removals to inherited attributes and gates configuration", () => {
  expect(resolveAddonAvailability(offer, [incomplete]).eligible).toBe(false);
  expect(buildAddonToggleMutation(offer, [incomplete]).action).toBe("hidden");
  expect(buildAddonToggleMutation({ ...offer, attributeBinding: launch }, cart.lines).action).toBe(
    "launch_configurator",
  );
  const add = buildAddonToggleMutation(offer, cart.lines);
  if (add.action !== "add") throw new Error("Expected add");
  const added = { ...base, lineId: "added", variantId: "extra", attributes: add.line.attributes };
  expect(
    buildAddonToggleMutation(offer, [
      ...cart.lines,
      added,
      { ...added, lineId: "other", attributes: [] },
    ]),
  ).toEqual({ action: "remove", lineIds: ["added"] });
});

it("leaves unrelated lines alone when the original configuration is unavailable", () => {
  const other = { ...complete, variantId: "extra" };
  expect(buildAddonToggleMutation(offer, [other])).toEqual({
    action: "hidden",
    reason: "missing_required_attributes",
  });
  expect(buildAddonToggleMutation(offer, [incomplete, complete], ["v"]).action).toBe("hidden");
});

it("only inherits from an eligible add-on anchor", () => {
  const wrong = {
    ...complete,
    lineId: "wrong",
    productId: "wrong",
    attributes: [{ key: "design", value: "wrong" }],
  };
  const mutation = buildAddonToggleMutation(
    {
      ...offer,
      requiredProductIds: ["parent"],
      attributeBinding: { mode: "inherit_from_cart", requiredKeys: ["design"] },
    },
    [wrong, complete],
  );
  expect(mutation).toMatchObject({
    action: "add",
    line: { attributes: [{ key: "design", value: "d1" }] },
  });
});
it("checks fallback values after duplicate keys have been merged", () => {
  expect(
    resolveOfferAction(
      {
        ...offer,
        attributeBinding: {
          ...binding,
          missingPolicy: "fallback_static",
          staticAttributes: [style, { key: "style", value: " " }],
        },
      },
      { lines: [] },
    ),
  ).toEqual(missing);
});

it("fails closed on blank requiredKeys and clears earlier values on trailing blank line attributes", () => {
  expect(
    resolveOfferAction(
      {
        ...offer,
        attributeBinding: { mode: "inherit_from_cart", requiredKeys: [] },
      },
      cart,
    ),
  ).toEqual(missing);
  const clearedLine = {
    ...complete,
    attributes: [{ key: "design", value: "d1" }, { key: "design", value: "   " }, style],
  };
  expect(resolveOfferAction(offer, { lines: [clearedLine] })).toEqual(missing);
});
