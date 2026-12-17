import { describe, expect, it } from "vitest";
import { compileDiscountRulesToFunctionManifest as compile } from "../src/manifest.ts";
import { planShopifyDiscountSync as plan, type ShopifyDiscountNode } from "../src/reconcile.ts";

const shipping = {
  type: "free_shipping",
  key: "shipping",
  currencyCode: "USD",
  thresholdCents: 5000,
  combinesWith: { productDiscounts: true },
} as const;
const manifest = compile([shipping], "shopify_function");
const node: ShopifyDiscountNode = {
  id: "2",
  key: shipping.key,
  configDigest: manifest.digest,
  status: "ACTIVE",
  combinesWith: shipping.combinesWith,
};

describe("Shopify discount reconciliation", () => {
  it("splits a manifest by key and converges after creation", () => {
    const multi = compile([shipping, { ...shipping, key: "other" }], "shopify_function");
    const { create } = plan([multi], []);
    expect(create.map((entry) => entry.key)).toEqual(["other", "shipping"]);
    expect(create[1]).toEqual({
      key: "shipping",
      manifest,
      configDigest: manifest.digest,
      combinesWith: { productDiscounts: true, orderDiscounts: false, shippingDiscounts: false },
      discountClasses: ["SHIPPING"],
    });
    expect(plan([manifest], [node])).toEqual({
      create: [],
      update: [],
      expire: [],
      unchanged: [node],
    });
  });

  it("updates stale configuration, combination flags and inactive status in place", () => {
    for (const stale of [
      { ...node, configDigest: "previous" },
      { ...node, combinesWith: { orderDiscounts: true } },
      { ...node, status: "EXPIRED" as const },
      { ...node, status: "SCHEDULED" as const },
    ]) {
      expect(plan([manifest], [stale]).update).toEqual([
        { ...plan([manifest], []).create[0], id: node.id },
      ]);
    }
  });

  it("expires removed, disabled, scheduled and duplicate offers exactly once", () => {
    const disabled = compile(
      [{ ...shipping, key: "disabled", enabled: false }],
      "shopify_function",
    );
    const duplicate = { ...node, id: "1", configDigest: "previous" };
    const old = { ...node, id: "3", key: "removed", status: "SCHEDULED" as const };
    const off = { ...node, id: "4", key: "disabled" };
    const expired = { ...node, id: "5", key: "removed", status: "EXPIRED" as const };
    const nodes = [node, old, duplicate, expired, off];
    const result = plan([manifest, disabled], nodes);
    expect(result).toEqual({
      create: [],
      update: [],
      expire: [off, old, duplicate],
      unchanged: [expired, node],
    });
    expect(plan([disabled, manifest], nodes.toReversed())).toEqual(result);
    expect(plan([], [node]).expire).toEqual([node]);
  });

  it("rejects ambiguous or untrusted input before returning operations", () => {
    expect(() => plan([manifest, manifest], [])).toThrow("Duplicate discount key");
    expect(() => plan([], [node, node])).toThrow("Duplicate discount node ID");
    expect(() => plan([], [{ ...node, id: "  " }])).toThrow(RangeError);
    expect(() => plan([], [{ ...node, key: "" }])).toThrow(RangeError);
    expect(() => plan([compile([shipping], "commerce_wasm")], [node])).toThrow(
      "Invalid Shopify target",
    );
    expect(() => plan([{ ...manifest, digest: "0".repeat(64) }], [node])).toThrow("digest");
  });

  it("reconciles discountClasses including filtered order tiers downgraded to PRODUCT", () => {
    const filteredOrder = compile(
      [
        {
          type: "tiered_spend",
          key: "filtered",
          currencyCode: "USD",
          discountClass: "order",
          excludedTags: ["gift-card"],
          tiers: [
            {
              thresholdCents: 1000,
              label: "10% off",
              rewardType: "percent_discount",
              discountPercent: 10,
            },
          ],
        },
      ],
      "shopify_function",
    );
    const created = plan([filteredOrder], []).create[0]!;
    expect(created.discountClasses).toEqual(["PRODUCT"]);
    const mismatchedNode: ShopifyDiscountNode = {
      id: "10",
      key: "filtered",
      configDigest: filteredOrder.digest,
      status: "ACTIVE",
      combinesWith: {},
      discountClasses: ["ORDER"],
    };
    expect(plan([filteredOrder], [mismatchedNode]).update).toEqual([{ ...created, id: "10" }]);
  });
});
