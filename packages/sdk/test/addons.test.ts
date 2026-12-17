import { it, expect } from "vitest";
import {
  buildAddonToggleMutation,
  isAddonEligible,
  planOrphanAddonRemovals,
  resolveAddonState,
} from "../src/core/addons.js";
const customAttributes = [{ key: "_gift_wrap", value: "true" }];
const config = { variantId: "wrap", customAttributes };
const line = {
  variantId: "wrap",
  lineId: "1",
  attributes: [...customAttributes, { key: "note", value: "hello" }],
};
it("requires variant and all configured attributes", () => {
  const lines = [
    { ...line, variantId: "other" },
    { ...line, attributes: [{ key: "_gift_wrap", value: "false" }] },
  ];
  expect(resolveAddonState(config, lines)).toMatchObject({ enabled: false, lineId: null });
  expect(buildAddonToggleMutation(config, lines)).toEqual({
    action: "add",
    line: { merchandiseId: "wrap", quantity: 1, attributes: customAttributes },
  });
});
it("removes all and only matching lines", () => {
  const lines = [line, { ...line, lineId: "2", attributes: [] }, { ...line, lineId: "3" }];
  expect(resolveAddonState(config, lines)).toMatchObject({ enabled: true, lineId: "1" });
  expect(buildAddonToggleMutation(config, lines)).toEqual({
    action: "remove",
    lineIds: ["1", "3"],
  });
});

it("matches an attribute-less add-on by variant and adds it with empty attributes", () => {
  const plain = { variantId: "wrap" };
  expect(buildAddonToggleMutation(plain, [])).toEqual({
    action: "add",
    line: { merchandiseId: "wrap", quantity: 1, attributes: [] },
  });
  expect(resolveAddonState(plain, [{ variantId: "wrap", lineId: "1" }]).lineIds).toEqual(["1"]);
});

it("copies attributes and scopes a selling-plan add-on to its own lines", () => {
  const attributes = [...customAttributes];
  const addon = { variantId: "wrap", customAttributes: attributes, sellingPlanId: "monthly" };
  const add = buildAddonToggleMutation(addon, []);
  attributes.length = 0;
  expect(add).toEqual({
    action: "add",
    line: {
      merchandiseId: "wrap",
      quantity: 1,
      attributes: customAttributes,
      sellingPlanId: "monthly",
    },
  });
  expect(
    buildAddonToggleMutation({ ...addon, customAttributes }, [
      line,
      { ...line, lineId: "2", sellingPlanId: "monthly" },
    ]),
  ).toEqual({
    action: "remove",
    lineIds: ["2"],
  });
});

it("rejects blank add-on identifiers", () => {
  expect(() => resolveAddonState({ variantId: " " }, [])).toThrow(RangeError);
  expect(() => buildAddonToggleMutation({ ...config, sellingPlanId: "" }, [])).toThrow(RangeError);
});

const wrap = { ...line, productId: "wrap", quantity: 1, unitPriceCents: 200 };
const protection = { ...wrap, lineId: "2", variantId: "protection", productId: "protection" };
const item = {
  lineId: "3",
  variantId: "large",
  productId: "shirt",
  tags: ["New", "Cotton"],
  quantity: 1,
  unitPriceCents: 2500,
};

it("removes all orphan lines once when the last regular item leaves", () => {
  const addons = [config, { variantId: "protection" }, config];
  const remaining = [protection, wrap, { ...wrap, lineId: "4" }];
  expect(isAddonEligible(config, [])).toBe(false);
  expect(isAddonEligible(config, remaining, ["protection"])).toBe(false);
  expect(planOrphanAddonRemovals(addons, [item, ...remaining])).toBeNull();
  expect(planOrphanAddonRemovals(addons, remaining)).toEqual({
    action: "remove",
    lineIds: ["1", "4", "2"],
  });
  expect(planOrphanAddonRemovals(addons, [])).toBeNull();
});

it("respects opt-out, selling plans and attributes without letting other add-ons anchor a line", () => {
  const addons = [
    { ...config, sellingPlanId: "monthly" },
    { variantId: "protection", autoRemoveOrphan: false },
  ];
  const monthly = { ...wrap, lineId: "4", sellingPlanId: "monthly" };
  expect(
    planOrphanAddonRemovals(addons, [
      wrap,
      protection,
      monthly,
      {
        ...monthly,
        lineId: "5",
        attributes: [],
      },
    ]),
  ).toEqual({ action: "remove", lineIds: ["4"] });
});

it("removes only the paired add-on when its required product leaves", () => {
  const paired = { ...config, requiredProductIds: ["hat", "shirt"] };
  const other = { ...item, lineId: "4", productId: "pants", variantId: "small" };
  const remaining = [wrap, protection, other];
  const addons = [paired, { variantId: "protection" }];
  expect(isAddonEligible(paired, [item])).toBe(true);
  expect(planOrphanAddonRemovals(addons, [...remaining, item])).toBeNull();
  expect(isAddonEligible(paired, remaining)).toBe(false);
  expect(planOrphanAddonRemovals(addons, remaining)).toEqual({ action: "remove", lineIds: ["1"] });
});

it("requires one regular line matching every configured filter with exact tag case", () => {
  const paired = {
    ...config,
    requiredVariantIds: ["medium", "large"],
    requiredTags: ["Sale", "Cotton"],
  };
  expect(isAddonEligible(paired, [item])).toBe(true);
  expect(
    isAddonEligible(paired, [
      { ...item, tags: ["cotton"] },
      { ...item, lineId: "4", variantId: "small" },
    ]),
  ).toBe(false);
  expect(isAddonEligible(paired, [{ ...item, tags: undefined }])).toBe(false);
});

it("ignores zero-quantity anchors and validates config across eligibility and orphan helpers", () => {
  expect(isAddonEligible(config, [{ ...item, quantity: 0 }])).toBe(false);
  expect(planOrphanAddonRemovals([config], [{ ...item, quantity: 0 }, wrap])).toEqual({
    action: "remove",
    lineIds: ["1"],
  });
  expect(() => isAddonEligible({ variantId: " " }, [item])).toThrow(RangeError);
  expect(() =>
    planOrphanAddonRemovals([{ variantId: " ", autoRemoveOrphan: false }], [item]),
  ).toThrow(RangeError);
});
