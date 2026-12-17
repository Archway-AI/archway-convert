import { it, expect } from "vitest";
import { resolveAddonState, buildAddonToggleMutation } from "../src/core/addons.js";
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
