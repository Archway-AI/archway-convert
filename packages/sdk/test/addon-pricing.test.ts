import { expect, it } from "vitest";
import { resolveAddonAvailability, resolveAddonPriceCents } from "../src/core/addons.js";

const base = { variantId: "wrap", excludedTags: ["extra"], excludedVariantIds: ["other"] };
const line = { lineId: "l", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 105 };
const lines = [
  line,
  { ...line, lineId: "w", variantId: "wrap" },
  { ...line, lineId: "e", tags: ["extra"] },
  { ...line, lineId: "o", variantId: "other" },
  { ...line, lineId: "g", attributes: [{ key: "_archway_convert_gift", value: "true" }] },
];
const percentage = {
  ...base,
  pricingMode: "percent_of_eligible_subtotal",
  percentBps: 1000,
} as const;

it("excludes the add-on itself, managed gifts, tags and variants before rounding and clamping", () => {
  expect(resolveAddonPriceCents(percentage, lines)).toBe(11);
  expect(resolveAddonPriceCents({ ...percentage, minPriceCents: 20 }, lines)).toBe(20);
  expect(resolveAddonPriceCents({ ...percentage, maxPriceCents: 5 }, lines)).toBe(5);
  expect(
    resolveAddonPriceCents({ ...percentage, percentBps: 10000 }, [
      { ...line, unitPriceCents: Number.MAX_SAFE_INTEGER },
    ]),
  ).toBe(Number.MAX_SAFE_INTEGER);
});

it("uses the highest unlocked tier, falling back to fixed pricing below the first", () => {
  const fixed = { ...base, priceCents: 99 };
  const tiered = {
    ...fixed,
    pricingMode: "subtotal_tiers",
    tiers: [
      { minSubtotalCents: 106, priceCents: 10 },
      { minSubtotalCents: 105, priceCents: 30 },
      { minSubtotalCents: 50, priceCents: 50 },
    ],
  } as const;
  expect(resolveAddonPriceCents(fixed, lines)).toBe(99);
  expect(resolveAddonPriceCents(tiered, lines)).toBe(30);
  expect(resolveAddonPriceCents(tiered, [])).toBe(99);
});

it("rejects invalid cents, bounds and rates before quoting a price", () => {
  for (const config of [
    { ...base, priceCents: -1 },
    { ...percentage, percentBps: 0.5 },
    { ...percentage, minPriceCents: 5, maxPriceCents: 4 },
    {
      ...base,
      pricingMode: "subtotal_tiers",
      tiers: [{ minSubtotalCents: 4000, priceCents: 2.1 }],
    },
  ] as const)
    expect(() => resolveAddonPriceCents(config, lines)).toThrow(RangeError);
});

it("keeps the displayed quote stable when toggling the add-on", () => {
  expect(resolveAddonAvailability(percentage, [line])).toMatchObject({
    priceCents: 11,
    enabled: false,
    eligible: true,
  });
  expect(resolveAddonAvailability(percentage, lines)).toMatchObject({
    priceCents: 11,
    enabled: true,
    eligible: true,
    lineIds: ["w"],
  });
});
