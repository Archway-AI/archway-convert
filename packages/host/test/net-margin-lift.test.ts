import {
  computeNetMarginLift,
  computeNetMarginLiftWasm,
  loadConvertKernelWasm,
} from "@archwayai/convert-rules-engine";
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
  exposureHash?: string,
): SettledOrder => ({
  orderId,
  variantKey,
  currencyCode,
  grossRevenueCents,
  discountCents,
  lines,
  ...(exposureHash === undefined ? {} : { exposureHash }),
});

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
        order("1", "control", 2000, 0, [{ variantId: "tee", quantity: 2 }], "USD", "control-0"),
        order(
          "2",
          "gwp",
          2000,
          0,
          [
            { variantId: "tee", quantity: 2 },
            { variantId: "gift", quantity: 1 },
          ],
          "USD",
          "gwp-0",
        ),
        order("3", "gwp", 1500, 200, [{ variantId: "mug", quantity: 3 }], "USD", "gwp-1"),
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
        convertingExposures: 1,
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
        convertingExposures: 2,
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
      [order("1", "t", max, 0, [], "USD", "t-0")],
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
      orders.push(
        order(
          `c${i}`,
          "control",
          2000,
          0,
          [{ variantId: "tee", quantity: 1 }],
          "USD",
          `control-${i}`,
        ),
      );
    }
    for (let i = 0; i < 48; i++) {
      orders.push(
        order(
          `g${i}`,
          "gwp",
          2000,
          0,
          [
            { variantId: "tee", quantity: 1 },
            { variantId: "gift", quantity: 2 },
          ],
          "USD",
          `gwp-${i}`,
        ),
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

  it("squares each repeat buyer's summed net contribution, not each order", async () => {
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    const tee = [{ variantId: "tee", quantity: 1 }];
    // Control: 10 one-time buyers each netting 1200. Treatment: 4 subjects each place 3 orders netting 1200.
    const orders: SettledOrder[] = [];
    for (let i = 0; i < 10; i++)
      orders.push(order(`c${i}`, "control", 2000, 0, tee, "USD", `control-${i}`));
    for (let i = 0; i < 12; i++) {
      orders.push(order(`t${i}`, "t", 2000, 0, tee, "USD", `t-${i % 4}`));
    }
    const [control, treatment] = aggregateNetMarginArms(
      [...exposures("control", 100), ...exposures("t", 100)],
      orders,
      [],
      cogs,
    );
    expect(control!.sumSquaredNetContributionCents).toBe(10 * 1200 * 1200);
    // Per subject: 4 * 3600^2. Per order would understate the spread at 12 * 1200^2.
    expect(treatment!.sumSquaredNetContributionCents).toBe(4 * 3600 * 3600);
    const p = computeNetMarginLiftWasm(kernel, { control: control!, treatments: [treatment!] })
      .treatments[0]!.probNetProfitPositive!;
    const perOrder = computeNetMarginLiftWasm(kernel, {
      control: control!,
      // Per-order squares are infeasible for 4 buyers, so compare as if each order were its own buyer.
      treatments: [
        {
          ...treatment!,
          convertingExposures: undefined,
          sumSquaredNetContributionCents: 12 * 1200 * 1200,
        },
      ],
    }).treatments[0]!.probNetProfitPositive!;
    expect(p).toBeLessThan(perOrder);
    // Without the orders' subjects the observed variance is unknown: fall back instead of guessing.
    const anonymous = aggregateNetMarginArms(
      exposures("t", 100),
      orders.filter((o) => o.variantKey === "t").map((o) => order(o.orderId, "t", 2000, 0, tee)),
      [],
      cogs,
    );
    expect(anonymous[0]).not.toHaveProperty("sumSquaredNetContributionCents");
    expect(anonymous[0]).not.toHaveProperty("convertingExposures");
  });

  it("accepts a single exposed subject placing two orders as one conversion", async () => {
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    const free = [] as const;
    const [control, treatment] = aggregateNetMarginArms(
      [...exposures("control", 1), ...exposures("t", 1)],
      [order("a", "t", 10, 0, free, "USD", "t-0"), order("b", "t", 10, 0, free, "USD", "t-0")],
      [],
      cogs,
      { currencyCode: "USD" },
    );
    expect(treatment).toMatchObject({
      exposures: 1,
      orders: 2,
      convertingExposures: 1,
      grossRevenueCents: 20,
      sumSquaredNetContributionCents: 400,
    });
    const result = computeNetMarginLiftWasm(kernel, {
      control: control!,
      treatments: [treatment!],
    });
    expect(result.treatments[0]).toMatchObject({ orders: 2, convertingExposures: 1 });
    expect(result.treatments[0]!.conversionRate).toBe(1);
  });

  it("does not let repeat purchases inflate conversion guardrails", async () => {
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    const tee = [{ variantId: "tee", quantity: 1 }];
    // 10 exposures; 2 distinct buyers place 5 orders each.
    const orders = Array.from({ length: 10 }, (_, i) =>
      order(`t${i}`, "t", 2000, 0, tee, "USD", `t-${i % 2}`),
    );
    orders.push(order("c0", "control", 2000, 0, tee, "USD", "control-0"));
    orders.push(order("c1", "control", 2000, 0, tee, "USD", "control-1"));
    const [control, treatment] = aggregateNetMarginArms(
      [...exposures("control", 10), ...exposures("t", 10)],
      orders,
      [],
      cogs,
      { variants: [{ variantKey: "control" }, { variantKey: "t" }] },
    );
    expect(treatment).toMatchObject({ orders: 10, convertingExposures: 2 });
    const result = computeNetMarginLiftWasm(kernel, {
      control: control!,
      treatments: [treatment!],
      guardrails: { minConversionsPerArm: 3 },
    });
    expect(result.treatments[0]!.conversionRate).toBe(0.2);
    expect(result.treatments[0]!.guardrailReasons).toContain("insufficient_treatment_conversions");
  });

  it("fails closed on unexposed or unattributable repeat orders", async () => {
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    // A settled order whose subject was never exposed to its arm.
    expect(
      codeOf(() =>
        aggregateNetMarginArms(
          exposures("t", 1),
          [order("a", "t", 10, 0, [], "USD", "x")],
          [],
          cogs,
        ),
      ),
    ).toBe("unexposed_order");
    // Without exposureHash, orders > exposures cannot be told apart from impossible data.
    expect(
      codeOf(() =>
        aggregateNetMarginArms(
          exposures("t", 1),
          [order("a", "t", 10, 0, []), order("b", "t", 10, 0, [])],
          [],
          cogs,
        ),
      ),
    ).toBe("unattributed_repeat_orders");
    // An impossible second moment against the distinct buyers is still refused by the kernel.
    const [control, treatment] = aggregateNetMarginArms(
      [...exposures("control", 10), ...exposures("t", 10)],
      [
        order("c", "control", 10, 0, [], "USD", "control-0"),
        ...Array.from({ length: 10 }, (_, i) =>
          order(`t${i}`, "t", 100, 0, [], "USD", `t-${i % 2}`),
        ),
      ],
      [],
      cogs,
    );
    expect(() =>
      computeNetMarginLiftWasm(kernel, {
        control: control!,
        treatments: [{ ...treatment!, sumSquaredNetContributionCents: 499_999 }],
      }),
    ).toThrow("Invalid squared net contribution");
  });

  it("judges attribution per arm: an unattributed control order does not inflate treatment conversions", async () => {
    const kernel = await loadConvertKernelWasm(undefined, "wasm");
    const tee = [{ variantId: "tee", quantity: 1 }];
    // 2 exposures per arm. Treatment: one attributed buyer places 2 orders. Control: 1 order with no exposureHash.
    const [control, treatment] = aggregateNetMarginArms(
      [...exposures("control", 2), ...exposures("t", 2)],
      [
        order("t0", "t", 2000, 0, tee, "USD", "t-0"),
        order("t1", "t", 2000, 0, tee, "USD", "t-0"),
        order("c0", "control", 2000, 0, tee),
      ],
      [],
      cogs,
      { variants: [{ variantKey: "control" }, { variantKey: "t" }] },
    );
    expect(treatment).toMatchObject({
      exposures: 2,
      orders: 2,
      convertingExposures: 1,
      sumSquaredNetContributionCents: 2400 * 2400,
    });
    expect(control).toMatchObject({ exposures: 2, orders: 1 });
    expect(control).not.toHaveProperty("convertingExposures");
    expect(control).not.toHaveProperty("sumSquaredNetContributionCents");
    const input = {
      control: control!,
      treatments: [treatment!],
      guardrails: { minConversionsPerArm: 2 },
    };
    for (const result of [computeNetMarginLift(input), computeNetMarginLiftWasm(kernel, input)]) {
      expect(result.treatments[0]).toMatchObject({
        convertingExposures: 1,
        guardrailsPassed: false,
      });
      expect(result.treatments[0]!.conversionRate).toBe(0.5);
      expect(result.treatments[0]!.guardrailReasons).toContain(
        "insufficient_treatment_conversions",
      );
    }
  });

  it("fails closed when one arm mixes attributed and unattributed orders", () => {
    expect(
      codeOf(() =>
        aggregateNetMarginArms(
          [...exposures("control", 2), ...exposures("t", 2)],
          [
            order("c0", "control", 10, 0, [], "USD", "control-0"),
            order("a", "t", 10, 0, [], "USD", "t-0"),
            order("b", "t", 10, 0, []),
          ],
          [],
          cogs,
        ),
      ),
    ).toBe("mixed_order_attribution");
  });
});
