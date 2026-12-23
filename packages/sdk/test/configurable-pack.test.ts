import { describe, expect, it } from "vitest";
import {
  buildConfiguratorReturnPlan,
  planVariantUpgradePreservingAttributes,
  type ConfiguratorReturnIntent,
} from "../src/core/configurable-pack.js";

const engraved = (lineId: string, engraving: string, extra: object = {}) => ({
  lineId,
  variantId: "std",
  quantity: 2,
  attributes: [
    { key: "Engraving", value: engraving },
    { key: "FontStyle", value: "Script" },
    { key: "_configurator_session", value: `s-${lineId}` },
  ],
  ...extra,
});

describe("planVariantUpgradePreservingAttributes", () => {
  it("swaps the variant and keeps public and internal attributes, quantity and selling plan", () => {
    const plan = planVariantUpgradePreservingAttributes(
      [
        { lineId: "x", variantId: "mug", quantity: 1 },
        engraved("a", "To Ana", { sellingPlanId: "sp1" }),
      ],
      { fromVariantId: "std", toVariantId: "deluxe" },
    );
    expect(plan).toEqual({
      kind: "update_line",
      lineId: "a",
      fromVariantId: "std",
      toVariantId: "deluxe",
      quantity: 2,
      sellingPlanId: "sp1",
      attributes: [
        { key: "Engraving", value: "To Ana" },
        { key: "FontStyle", value: "Script" },
        { key: "_configurator_session", value: "s-a" },
      ],
      preservedKeys: ["Engraving", "FontStyle", "_configurator_session"],
    });
  });

  it("refuses to guess between differently personalized lines of the same variant", () => {
    const lines = [engraved("a", "To Ana"), engraved("b", "To Ben")];
    expect(
      planVariantUpgradePreservingAttributes(lines, {
        fromVariantId: "std",
        toVariantId: "deluxe",
      }),
    ).toEqual({
      kind: "ambiguous_target",
      matchingLineIds: ["a", "b"],
    });
    const byId = planVariantUpgradePreservingAttributes(lines, {
      fromVariantId: "std",
      toVariantId: "deluxe",
      lineId: "b",
    });
    expect(byId).toMatchObject({ kind: "update_line", lineId: "b" });
    const byMatch = planVariantUpgradePreservingAttributes(lines, {
      fromVariantId: "std",
      toVariantId: "deluxe",
      matchAttributes: [{ key: "Engraving", value: "To Ben" }],
    });
    expect(byMatch).toMatchObject({ kind: "update_line", lineId: "b" });
  });

  it("requires an explicit lineId between a subscription line and a one-time line with identical attributes", () => {
    const attributes = engraved("a", "Same").attributes;
    const lines = [
      { ...engraved("sub", "Same"), attributes, quantity: 1, sellingPlanId: "monthly" },
      { ...engraved("once", "Same"), attributes, quantity: 3 },
    ];
    expect(
      planVariantUpgradePreservingAttributes(lines, {
        fromVariantId: "std",
        toVariantId: "deluxe",
      }),
    ).toEqual({ kind: "ambiguous_target", matchingLineIds: ["sub", "once"] });
    const sameQuantity = [lines[0]!, { ...lines[1]!, quantity: 1 }];
    expect(
      planVariantUpgradePreservingAttributes(sameQuantity, {
        fromVariantId: "std",
        toVariantId: "deluxe",
      }),
    ).toMatchObject({ kind: "ambiguous_target" });
    const sameSellingPlan = [
      { ...lines[0]!, quantity: 3 },
      { ...lines[1]!, sellingPlanId: "monthly" },
    ];
    expect(
      planVariantUpgradePreservingAttributes(sameSellingPlan.toReversed(), {
        fromVariantId: "std",
        toVariantId: "deluxe",
      }),
    ).toMatchObject({ kind: "update_line", lineId: "once" });
    expect(
      planVariantUpgradePreservingAttributes(lines, {
        fromVariantId: "std",
        toVariantId: "deluxe",
        lineId: "once",
      }),
    ).toMatchObject({ kind: "update_line", lineId: "once", quantity: 3 });
  });

  it("picks the first of identical lines deterministically", () => {
    const lines = [
      engraved("a", "Same"),
      { ...engraved("b", "Same"), attributes: engraved("a", "Same").attributes },
    ];
    expect(
      planVariantUpgradePreservingAttributes(lines, {
        fromVariantId: "std",
        toVariantId: "deluxe",
      }),
    ).toMatchObject({ kind: "update_line", lineId: "a" });
  });

  it("never lets an overlay wipe customization keys", () => {
    const upgrade = {
      fromVariantId: "std",
      toVariantId: "deluxe",
      overlayAttributes: [
        { key: "Engraving", value: "" },
        { key: "FontStyle", value: "Block" },
        { key: "Tier", value: "Deluxe" },
        { key: "Dedication", value: "Default" },
      ],
    };
    const keep = planVariantUpgradePreservingAttributes([engraved("a", "To Ana")], upgrade);
    expect(keep).toMatchObject({
      attributes: [
        { key: "Engraving", value: "To Ana" },
        { key: "FontStyle", value: "Script" },
        { key: "_configurator_session", value: "s-a" },
        { key: "Tier", value: "Deluxe" },
        { key: "Dedication", value: "Default" },
      ],
    });

    const allowed = planVariantUpgradePreservingAttributes([engraved("a", "To Ana")], {
      ...upgrade,
      overlayPolicy: { overwriteKeys: "all", protectedKeys: ["Engraving", "Dedication"] },
    });
    expect(allowed).toMatchObject({
      attributes: [
        { key: "Engraving", value: "To Ana" },
        { key: "FontStyle", value: "Block" },
        { key: "_configurator_session", value: "s-a" },
        { key: "Tier", value: "Deluxe" },
      ],
      preservedKeys: ["Engraving", "_configurator_session"],
    });
  });

  it("reports why a line is not eligible", () => {
    const lines = [engraved("a", "To Ana"), { ...engraved("d", "To Dee"), variantId: "deluxe" }];
    const plan = (extra: object) =>
      planVariantUpgradePreservingAttributes(lines, {
        fromVariantId: "std",
        toVariantId: "deluxe",
        ...extra,
      });
    expect(plan({ lineId: "zz" })).toEqual({ kind: "not_eligible", reason: "line_not_found" });
    expect(plan({ lineId: "d" })).toEqual({ kind: "not_eligible", reason: "already_upgraded" });
    expect(plan({ lineId: "a", matchAttributes: [{ key: "Engraving", value: "nope" }] })).toEqual({
      kind: "not_eligible",
      reason: "variant_mismatch",
    });
    expect(plan({ matchAttributes: [{ key: "Engraving", value: "nope" }] })).toEqual({
      kind: "not_eligible",
      reason: "no_matching_line",
    });
    expect(() => plan({ toVariantId: "std" })).toThrow(RangeError);
    expect(() => plan({ toVariantId: " " })).toThrow(RangeError);
  });
});

describe("buildConfiguratorReturnPlan", () => {
  const intent: ConfiguratorReturnIntent = {
    configuratorFlowKey: "engrave",
    variantId: "companion",
    quantity: 1,
    returnContext: "cart",
    prefillAttributes: [{ key: "FontStyle", value: "Script" }],
    requiredKeys: ["Engraving", "FontStyle"],
    experiment: { experimentId: "exp1", variantKey: "a" },
  };

  it("builds a cart line with attribution and a value-free completion event", () => {
    const plan = buildConfiguratorReturnPlan(
      intent,
      [
        { key: "Engraving", value: "Forever, J" },
        { key: "_archway_exp", value: "forged" },
      ],
      {
        utm: { utm_source: "newsletter", utm_campaign: "jane@example.com" },
        metadata: { channel: "drawer", customer_email: "x", note: "4111 1111 1111 1111" },
      },
    );
    expect(plan).toEqual({
      kind: "ready",
      line: {
        merchandiseId: "companion",
        quantity: 1,
        attributes: [
          { key: "FontStyle", value: "Script" },
          { key: "Engraving", value: "Forever, J" },
          { key: "_archway_exp", value: "exp1" },
          { key: "_archway_var", value: "a" },
          { key: "_archway_utm_source", value: "newsletter" },
        ],
      },
      telemetry: {
        event: "configurator_completed",
        configuratorFlowKey: "engrave",
        variantId: "companion",
        experimentId: "exp1",
        variantKey: "a",
        attributeKeys: ["FontStyle", "Engraving"],
        metadata: { channel: "drawer" },
      },
    });
    expect(JSON.stringify(plan.kind === "ready" && plan.telemetry)).not.toContain("Forever");
  });

  it("prefers explicit attribution over the launch experiment", () => {
    const plan = buildConfiguratorReturnPlan(intent, [{ key: "Engraving", value: "J" }], {
      experiment: { experimentId: "exp2", variantKey: "b" },
    });
    expect(plan.kind === "ready" && plan.line.attributes.slice(-2)).toEqual([
      { key: "_archway_exp", value: "exp2" },
      { key: "_archway_var", value: "b" },
    ]);
  });

  it("rejects returns that miss required keys", () => {
    expect(buildConfiguratorReturnPlan(intent, [{ key: "Engraving", value: "  " }])).toEqual({
      kind: "incomplete",
      missingKeys: ["Engraving"],
    });
    expect(buildConfiguratorReturnPlan({ ...intent, requiredKeys: [] }, [])).toEqual({
      kind: "incomplete",
      missingKeys: [],
    });
    expect(() => buildConfiguratorReturnPlan({ ...intent, quantity: 0 }, [])).toThrow(RangeError);
  });
});
