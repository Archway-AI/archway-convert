import { computeNetMarginLiftWasm, loadConvertKernelWasm } from "@archwayai/convert-rules-engine";
import { describe, expect, it } from "vitest";
import {
  aggregateNetMarginArms,
  NetMarginAggregationError,
  type NetMarginExposure,
  type OrderRefund,
  type SettledOrder,
} from "../src/index.ts";

const exposures = (variantKey: string, count: number, offset = 0): NetMarginExposure[] =>
  Array.from({ length: count }, (_, i) => ({
    variantKey,
    exposureHash: `${variantKey}-${i + offset}`,
  }));

const order = (
  orderId: string,
  variantKey: string,
  grossRevenueCents: number,
  discountCents: number,
  lines: SettledOrder["lines"],
  currencyCode = "USD",
): SettledOrder => ({ orderId, variantKey, currencyCode, grossRevenueCents, discountCents, lines });

const refund = (
  refundId: string,
  orderId: string,
  amountCents: number,
  currencyCode = "USD",
): OrderRefund => ({
  refundId,
  orderId,
  currencyCode,
  amountCents,
});

const cogs = new Map([
  ["tee", 800],
  ["mug", 300],
  ["gift", 450],
]);

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(NetMarginAggregationError);
    return (error as NetMarginAggregationError).code;
  }
  return "no error";
}

describe("aggregateNetMarginArms", () => {
  it("sums exact ledgers per arm with gift COGS, refunds and discounts", () => {
    const arms = aggregateNetMarginArms(
      [...exposures("control", 4), ...exposures("gwp", 4)],
      [
        order("1", "control", 2000, 0, [{ variantId: "tee", quantity: 2 }]),
        order("2", "gwp", 2000, 0, [
          { variantId: "tee", quantity: 2 },
          { variantId: "gift", quantity: 1 },
        ]),
        order("3", "gwp", 1500, 200, [{ variantId: "mug", quantity: 3 }]),
      ],
      [refund("r1", "3", 500)],
      cogs,
      {
        variants: [
          { variantKey: "control", weight: 50 },
          { variantKey: "gwp", weight: 50 },
        ],
      },
    );
    expect(arms).toEqual([
      {
        variantKey: "control",
        currencyCode: "USD",
        weight: 50,
        exposures: 4,
        orders: 1,
        grossRevenueCents: 2000,
        refundedCents: 0,
        discountCostCents: 0,
        cogsCents: 1600,
        sumSquaredNetContributionCents: 400 * 400,
      },
      {
        variantKey: "gwp",
        currencyCode: "USD",
        weight: 50,
        exposures: 4,
        orders: 2,
        grossRevenueCents: 3500,
        refundedCents: 500,
        discountCostCents: 200,
        cogsCents: 1600 + 450 + 900,
        // Order 2 nets -50, order 3 nets 1500 - 500 - 200 - 900 = -100.
        sumSquaredNetContributionCents: 50 * 50 + 100 * 100,
      },
    ]);
  });

  it("counts replayed exposures, orders and refund transactions once", () => {
    const o = order("9", "t", 1000, 0, [{ variantId: "mug", quantity: 1 }]);
    const replayed = { ...o, lines: [{ quantity: 1, variantId: "mug" }] };
    const once = aggregateNetMarginArms(exposures("t", 2), [o], [refund("r", "9", 100)], cogs);
    const twice = aggregateNetMarginArms(
      [...exposures("t", 2), ...exposures("t", 2)],
      [o, replayed, o],
      [refund("r", "9", 100), refund("r", "9", 100)],
      cogs,
    );
    expect(twice).toEqual(once);
    expect(once[0]).toMatchObject({ exposures: 2, orders: 1, refundedCents: 100 });
    // Two distinct refund transactions on one order both count.
    const partials = aggregateNetMarginArms(
      exposures("t", 2),
      [o],
      [refund("a", "9", 100), refund("b", "9", 250), refund("c", "elsewhere", 999)],
      cogs,
    );
    expect(partials[0]!.refundedCents).toBe(350);
  });

  it("refuses conflicting replays instead of picking one", () => {
    const o = order("9", "t", 1000, 0, []);
    expect(
      codeOf(() => aggregateNetMarginArms([], [o, { ...o, grossRevenueCents: 1 }], [], cogs)),
    ).toBe("conflicting_order");
    expect(
      codeOf(() =>
        aggregateNetMarginArms([], [o], [refund("r", "9", 1), refund("r", "9", 2)], cogs),
      ),
    ).toBe("conflicting_refund");
    expect(
      codeOf(() =>
        aggregateNetMarginArms(
          [
            { variantKey: "a", exposureHash: "s" },
            { variantKey: "b", exposureHash: "s" },
          ],
          [o],
          [],
          cogs,
        ),
      ),
    ).toBe("conflicting_exposure");
  });

  it("rejects mixed currencies cleanly", () => {
    const usd = order("1", "t", 1000, 0, []);
    expect(
      codeOf(() => aggregateNetMarginArms([], [usd, order("2", "t", 1, 0, [], "EUR")], [], cogs)),
    ).toBe("currency_mismatch");
    expect(
      codeOf(() => aggregateNetMarginArms([], [usd], [refund("r", "1", 1, "CAD")], cogs)),
    ).toBe("currency_mismatch");
    expect(codeOf(() => aggregateNetMarginArms([], [usd], [], cogs, { currencyCode: "GBP" }))).toBe(
      "currency_mismatch",
    );
    expect(codeOf(() => aggregateNetMarginArms(exposures("t", 1), [], [], cogs))).toBe(
      "missing_currency",
    );
  });

  it("fails closed on unknown COGS, malformed amounts and overflow", () => {
    expect(
      codeOf(() =>
        aggregateNetMarginArms(
          [],
          [order("1", "t", 1, 0, [{ variantId: "hat", quantity: 1 }])],
          [],
          cogs,
        ),
      ),
    ).toBe("missing_unit_cogs");
    expect(
      codeOf(() =>
        aggregateNetMarginArms(
          [],
          [order("1", "t", 1, 0, [{ variantId: "toString", quantity: 1 }])],
          [],
          {},
        ),
      ),
    ).toBe("missing_unit_cogs");
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) {
      expect(
        codeOf(() => aggregateNetMarginArms([], [order("1", "t", bad, 0, [])], [], cogs)),
      ).toBe("invalid_record");
    }
    const max = Number.MAX_SAFE_INTEGER;
    expect(
      codeOf(() =>
        aggregateNetMarginArms(
          [],
          [order("1", "t", max, 0, []), order("2", "t", 1, 0, [])],
          [],
          cogs,
        ),
      ),
    ).toBe("amount_overflow");
    // A huge single order still aggregates exactly, without the unsafe squared-net variance input.
    const [arm] = aggregateNetMarginArms(
      exposures("t", 1),
      [order("1", "t", max, 0, [])],
      [],
      cogs,
    );
    expect(arm).toMatchObject({ grossRevenueCents: max });
    expect(arm).not.toHaveProperty("sumSquaredNetContributionCents");
  });

  it("feeds the kernel and exposes a value-destroying gift-with-purchase promo", async () => {
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    const orders: SettledOrder[] = [];
    for (let i = 0; i < 40; i++) {
      orders.push(order(`c${i}`, "control", 2000, 0, [{ variantId: "tee", quantity: 1 }]));
    }
    for (let i = 0; i < 48; i++) {
      orders.push(
        order(`g${i}`, "gwp", 2000, 0, [
          { variantId: "tee", quantity: 1 },
          { variantId: "gift", quantity: 2 },
        ]),
      );
    }
    const [control, gwp] = aggregateNetMarginArms(
      [...exposures("control", 500), ...exposures("gwp", 500)],
      orders,
      [refund("r", "g0", 2000)],
      cogs,
    );
    const result = computeNetMarginLiftWasm(kernel, { control: control!, treatments: [gwp!] });
    expect(result.treatments[0]).toMatchObject({
      valueDestroying: true,
      varianceSource: "supplied",
      guardrailsPassed: false,
    });
    expect(result.treatments[0]!.grossLiftPct).toBeGreaterThan(0);
    expect(result.treatments[0]!.projectedIncrementalNetProfitCents).toBeLessThan(0);
  });
});
