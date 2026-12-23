import { describe, expect, it } from "vitest";
import {
  diagnoseAttributeBindings,
  diagnoseProfileBindings,
  type ProfileBlockLike,
} from "../src/binding-diagnostics.js";

const flows = { control: { configuratorFlowKey: "engrave" } };
const configure = { mode: "requires_configuration", configuratorFlowKey: "engrave" };
const block = (extra: Partial<ProfileBlockLike> & { key: string }): ProfileBlockLike => ({
  blockType: "smart_cart_cross_sell",
  surface: "cart",
  ...extra,
});
const codes = (blocks: ProfileBlockLike[], rulesets = []) =>
  diagnoseProfileBindings({ blocks, rulesets }).map((d) => [d.severity, d.code, d.path]);

const inherit = (missingPolicy: string) => ({
  mode: "inherit_from_cart",
  requiredKeys: ["Engraving"],
  missingPolicy,
  configuratorFlowKey: "monogram",
});
const addon = (key: string, variantId: string, requiredVariantIds: string[]) =>
  block({
    key,
    blockType: "smart_cart_addon",
    variantId,
    requiredVariantIds,
    autoRemoveOrphan: true,
  });

describe("diagnoseProfileBindings", () => {
  it("accepts a cart configurator offer with a bound flow", () => {
    expect(codes([block({ key: "x", attributeBinding: configure, flowBindings: flows })])).toEqual(
      [],
    );
    expect(diagnoseAttributeBindings).toBe(diagnoseProfileBindings);
  });

  it("flags configurator offers on checkout, thank-you, order-status and post-purchase surfaces", () => {
    const blocks = ["checkout", "thank_you", "order_status"].map((surface) =>
      block({
        key: surface,
        surface,
        blockType: "upsell_offer",
        attributeBinding: configure,
        flowBindings: flows,
      }),
    );
    blocks.push(
      block({
        key: "pp",
        surface: "post_purchase",
        blockType: "post_purchase_funnel",
        steps: [{ stepKey: "s1", attributeBinding: configure, flowBindings: flows }],
      }),
    );
    expect(codes(blocks)).toEqual([
      ["error", "configurator_on_locked_surface", "blocks[0].attributeBinding"],
      ["error", "configurator_on_locked_surface", "blocks[1].attributeBinding"],
      ["error", "configurator_on_locked_surface", "blocks[2].attributeBinding"],
      ["error", "configurator_on_locked_surface", "blocks[3].steps[0].attributeBinding"],
    ]);
  });

  it("flags inherited bindings that fall back to a flow the block does not bind", () => {
    expect(
      codes([
        block({ key: "a", attributeBinding: inherit("launch_configurator"), flowBindings: flows }),
        block({ key: "b", attributeBinding: inherit("configure") }),
        block({ key: "c", attributeBinding: inherit("hide") }),
      ]),
    ).toEqual([
      ["error", "unbound_configurator_flow", "blocks[0].attributeBinding.configuratorFlowKey"],
      ["error", "unbound_configurator_flow", "blocks[1].attributeBinding.configuratorFlowKey"],
    ]);
  });

  it("checks rule actions through the block that renders their ruleset", () => {
    const rulesets = [
      {
        id: "rs",
        rules: [{ id: "r1", action: { attributeBinding: configure } }],
        fallbackAction: {
          attributeBinding: { mode: "inherit_from_cart", requiredKeys: ["Engraving"] },
          customAttributes: [{ key: "Engraving", value: "Default" }],
        },
      },
    ];
    expect(
      codes(
        [block({ key: "co", surface: "checkout", blockType: "upsell_offer", rulesetKey: "rs" })],
        rulesets as never,
      ),
    ).toEqual([
      ["error", "configurator_on_locked_surface", "rulesets[0].rules[0].action.attributeBinding"],
      [
        "error",
        "unbound_configurator_flow",
        "rulesets[0].rules[0].action.attributeBinding.configuratorFlowKey",
      ],
      [
        "error",
        "static_attribute_clobbers_binding_key",
        "rulesets[0].fallbackAction.customAttributes[0]",
      ],
    ]);
  });

  it("flags static attributes and duplicate keys that clash with inherited personalization", () => {
    expect(
      codes([
        block({
          key: "x",
          attributeBinding: {
            mode: "inherit_from_cart",
            requiredKeys: ["Engraving", "FontStyle"],
            optionalKeys: ["FontStyle", "Dedication"],
          },
          customAttributes: [
            { key: "_bundle", value: "gift" },
            { key: "Engraving", value: "" },
            { key: "Dedication", value: "For you" },
          ],
        }),
      ]),
    ).toEqual([
      ["warning", "duplicate_binding_key", "blocks[0].attributeBinding"],
      ["error", "static_attribute_clobbers_binding_key", "blocks[0].customAttributes[1]"],
      ["warning", "static_attribute_clobbers_binding_key", "blocks[0].customAttributes[2]"],
    ]);
  });

  it("flags self-anchored, mutually anchored and add-on-anchored add-ons", () => {
    const diagnostics = diagnoseProfileBindings({
      blocks: [
        addon("self", "v-self", ["v-self", "mug"]),
        addon("a", "v-a", ["v-b"]),
        addon("b", "v-b", ["v-c"]),
        addon("c", "v-c", ["v-a"]),
        addon("leaf", "v-leaf", ["v-a", "mug"]),
        addon("ok", "v-ok", ["mug"]),
      ],
    });
    expect(diagnostics.map((d) => [d.severity, d.code, d.path])).toEqual([
      ["warning", "addon_self_anchor", "blocks[0].requiredVariantIds"],
      ["error", "addon_anchor_cycle", "blocks[1].requiredVariantIds"],
      ["error", "addon_anchor_cycle", "blocks[2].requiredVariantIds"],
      ["error", "addon_anchor_cycle", "blocks[3].requiredVariantIds"],
      ["warning", "addon_anchored_to_addon", "blocks[4].requiredVariantIds"],
    ]);
    expect(diagnostics[1]!.message).toContain("autoRemoveOrphan");
  });

  it("warns, without blocking, about a dead self-reference next to an ordinary merchandise anchor", () => {
    const diagnostics = diagnoseProfileBindings({
      blocks: [addon("self", "v-self", ["v-self", "mug"])],
    });
    expect(diagnostics.map((d) => [d.severity, d.code])).toEqual([
      ["warning", "addon_self_anchor"],
    ]);
    expect(diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    expect(diagnostics[0]!.message).toContain("can still anchor");
  });

  it("blocks a self-only anchor set and a pure add-on cycle with no ordinary merchandise", () => {
    const selfOnly = diagnoseProfileBindings({ blocks: [addon("self", "v-self", ["v-self"])] });
    expect(selfOnly.map((d) => [d.severity, d.code])).toEqual([["error", "addon_self_anchor"]]);
    expect(selfOnly[0]!.message).toContain("autoRemoveOrphan");

    const cycle = diagnoseProfileBindings({
      blocks: [addon("a", "v-a", ["v-b"]), addon("b", "v-b", ["v-a"])],
    });
    expect(cycle.map((d) => [d.severity, d.code, d.path])).toEqual([
      ["error", "addon_anchor_cycle", "blocks[0].requiredVariantIds"],
      ["error", "addon_anchor_cycle", "blocks[1].requiredVariantIds"],
    ]);

    const onlyAddonAnchors = diagnoseProfileBindings({
      blocks: [addon("ok", "v-ok", ["mug"]), addon("rider", "v-rider", ["v-ok"])],
    });
    expect(onlyAddonAnchors.map((d) => [d.severity, d.code])).toEqual([
      ["error", "addon_anchored_to_addon"],
    ]);
  });

  it("handles an empty profile", () => {
    expect(diagnoseProfileBindings({})).toEqual([]);
  });
});
