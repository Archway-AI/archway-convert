import { blocksToMdx, parseMdxToBlocks } from "@archwayai/mdx-blocks";
import { expect, test } from "vitest";
import {
  createBundleBuilderBlock,
  createOfferStripBlock,
  createQuantityBreakBlock,
  createTrustSignalsBlock,
} from "../src/cro-blocks.ts";

const base = { key: "volume", heading: "Buy more" };
const quantity = {
  ...base,
  slotKey: "main",
  tiers: [{ minQuantity: 2, unitPriceCents: 1099 }],
};
const strip = { ...base, key: "promo", ctaLabel: "Shop", href: "/shop" };

test("composes stable MDX references while keeping display props outside executable source", () => {
  const blocks = [
    createQuantityBreakBlock(quantity),
    createBundleBuilderBlock({
      ...base,
      key: "kit",
      slotKeys: ["main", "extra"],
      bundlePriceCents: 2500,
    }),
    createOfferStripBlock(strip),
    createTrustSignalsBlock({
      key: "trust",
      heading: "Our promise",
      signals: [{ label: "Easy returns", iconUrl: "https://example.org/check.svg" }],
    }),
  ];
  expect(blocks[0]).toEqual(createQuantityBreakBlock(quantity));
  expect(blocks[0]?.props).toEqual(quantity);
  expect(parseMdxToBlocks(blocksToMdx(blocks))).toEqual(
    ["QuantityBreak", "BundleBuilder", "OfferStrip", "TrustSignals"].map((component, i) => ({
      kind: "rawMdx",
      text: `<${component} blockKey="${blocks[i]?.props.key}" />`,
    })),
  );
});

test.each([-1, 2.1, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  "rejects invalid money %s",
  (amount) => {
    expect(() =>
      createQuantityBreakBlock({
        ...quantity,
        tiers: [{ minQuantity: 1, unitPriceCents: amount }],
      }),
    ).toThrow();
    expect(() =>
      createBundleBuilderBlock({
        ...base,
        slotKeys: ["first", "last"],
        bundlePriceCents: amount,
      }),
    ).toThrow();
  },
);

test.each([
  "javascript:alert(1)",
  "data:text/html,hello",
  "http://example.org",
  "//example.org",
  "/\\example.org",
  "/\n/evil",
  "https://user@example.org/",
  "/shop?token=test",
  "/contact/person%40example.org",
  "/./%2fexample.org",
  "/<script>",
])("rejects unsafe links and image sources %s", (href) => {
  expect(() => createOfferStripBlock({ ...strip, href })).toThrow();
  expect(() =>
    createTrustSignalsBlock({ ...base, signals: [{ label: "Safe", iconUrl: href }] }),
  ).toThrow();
});

test("rejects ambiguous tiers, invalid MDX keys, markup and private properties", () => {
  expect(() =>
    createQuantityBreakBlock({ ...quantity, tiers: [...quantity.tiers, ...quantity.tiers] }),
  ).toThrow();
  expect(() => createOfferStripBlock({ ...strip, key: '" onClick={x}' })).toThrow();
  for (const heading of [
    " ",
    "<img>",
    "person@example.org",
    "555-555-0100",
    "(555) 555-0100",
    "password=example",
    "Bearer " + "a".repeat(32),
  ]) {
    expect(() => createOfferStripBlock({ ...strip, heading })).toThrow();
  }
  const privateSignal = { label: "Shipping", apiKey: "private" };
  expect(() => createTrustSignalsBlock({ ...base, signals: [privateSignal] })).toThrow();
});
