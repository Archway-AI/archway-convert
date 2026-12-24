import type { NetMarginArm } from "@archwayai/convert-rules-engine";

/** One exposure of one subject to one variant. `exposureHash` is the subject's HMAC, never a raw token. */
export interface NetMarginExposure {
  readonly variantKey: string;
  readonly exposureHash: string;
}

export interface SettledOrderLine {
  readonly variantId: string;
  readonly quantity: number;
}

/** An attributed order once payment settled. Gift-with-purchase lines are ordinary lines here: they carry COGS. */
export interface SettledOrder {
  readonly orderId: string;
  readonly variantKey: string;
  /**
   * The ordering subject's `exposureHash`; it must be one of the arm's exposures. When every order carries it, a
   * repeat buyer's orders are summed before squaring and the arm reports `convertingExposures` (distinct buyers), so
   * `orders` may exceed `exposures` without inflating conversion. When any order lacks it, both
   * `sumSquaredNetContributionCents` and `convertingExposures` are omitted: the kernel then falls back to its
   * conservative variance and counts each order as a conversion, which requires `orders <= exposures` per arm (else
   * `unattributed_repeat_orders`).
   * Attribution is judged per arm: an arm with no unattributed orders keeps both fields whatever other arms do, and
   * an arm that mixes attributed and unattributed orders fails with `mixed_order_attribution`.
   */
  readonly exposureHash?: string | undefined;
  readonly currencyCode: string;
  /** Order revenue before refunds, in minor units. */
  readonly grossRevenueCents: number;
  /** Merchant-funded discount on the order, in minor units. */
  readonly discountCents: number;
  readonly lines: readonly SettledOrderLine[];
}

export interface OrderRefund {
  /** The refund transaction ID; replays of the same transaction count once. */
  readonly refundId: string;
  readonly orderId: string;
  readonly currencyCode: string;
  readonly amountCents: number;
}

export interface AggregateNetMarginOptions {
  /** Arms to emit, in order (control first) and with their weights. Variants seen only in the data follow. */
  readonly variants?: readonly { readonly variantKey: string; readonly weight?: number }[];
  /** The currency every order and refund must carry. Defaults to the first order's. */
  readonly currencyCode?: string;
}

export type NetMarginAggregationErrorCode =
  | "currency_mismatch"
  | "missing_currency"
  | "conflicting_exposure"
  | "conflicting_order"
  | "conflicting_refund"
  | "missing_unit_cogs"
  | "invalid_record"
  | "amount_overflow"
  /** An order's `exposureHash` is not one of its arm's exposures. */
  | "unexposed_order"
  /** An arm has more orders than exposures but not every order names its subject, so buyers cannot be counted. */
  | "unattributed_repeat_orders"
  /** An arm mixes orders with and without `exposureHash`, so its distinct buyers cannot be counted. */
  | "mixed_order_attribution";

export class NetMarginAggregationError extends Error {
  readonly code: NetMarginAggregationErrorCode;
  constructor(code: NetMarginAggregationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "NetMarginAggregationError";
    this.code = code;
  }
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function fail(code: NetMarginAggregationErrorCode, message: string): never {
  throw new NetMarginAggregationError(code, message);
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "")
    fail("invalid_record", `${field} must be a non-empty string`);
  return value;
}

function amount(value: unknown, field: string): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail("invalid_record", `${field} must be a non-negative safe integer`);
  }
  return BigInt(value);
}

function toSafeNumber(value: bigint, field: string): number {
  if (value > MAX_SAFE || value < -MAX_SAFE)
    fail("amount_overflow", `${field} exceeds the safe integer range`);
  return Number(value);
}

/** Key-order-independent fingerprint, so a replayed record with reordered keys is still the same record. */
function fingerprint(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${fingerprint(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function dedupe<T extends object>(
  records: readonly T[],
  id: (record: T) => string,
  code: "conflicting_order" | "conflicting_refund",
): T[] {
  const seen = new Map<string, { record: T; print: string | undefined }>();
  for (const record of records) {
    const key = id(record);
    const first = seen.get(key);
    if (!first) {
      seen.set(key, { record, print: undefined });
    } else {
      first.print ??= fingerprint(first.record);
      if (first.print !== fingerprint(record)) {
        fail(code, `${key} was delivered twice with different contents`);
      }
    }
  }
  const out: T[] = [];
  for (const entry of seen.values()) out.push(entry.record);
  return out;
}

function unitCogs(
  table: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  variantId: string,
): bigint {
  const cost =
    table instanceof Map
      ? table.get(variantId)
      : Object.hasOwn(table, variantId)
        ? (table as Readonly<Record<string, number>>)[variantId]
        : undefined;
  if (cost === undefined) fail("missing_unit_cogs", `no unit COGS for variant ${variantId}`);
  return amount(cost, `unit COGS of ${variantId}`);
}

interface ArmTotals {
  weight: number | undefined;
  subjects: Set<string>;
  orders: number;
  gross: bigint;
  refunded: bigint;
  discount: bigint;
  cogs: bigint;
  /** Net contribution per ordering subject, squared and summed only once every order is folded in. */
  netBySubject: Map<string, bigint>;
  /** Orders in this arm that name their subject, and those that do not. Attribution is judged per arm. */
  attributedOrders: number;
  unattributedOrders: number;
}

/**
 * Folds raw exposures, settled orders and refund transactions into exact per-arm `NetMarginArm`s for
 * `computeNetMarginLiftWasm`. Pure and idempotent: a replayed exposure, order or refund transaction counts once, and
 * a replay that disagrees with the first delivery throws instead of picking one. Every amount is summed in BigInt;
 * a mixed currency throws `currency_mismatch` rather than corrupting the sums.
 *
 * Refunds reduce settled revenue but not COGS (shipped goods stay a cost). Refunds of orders outside the cohort are
 * ignored. Each subject's net contribution (all of a repeat buyer's orders together) is also squared and summed, so
 * the kernel can use observed variance; that input is omitted when an arm's orders carry no `exposureHash` or the sum
 * leaves the safe integer range. `orders` stays the settled transaction count (all revenue, refunds and COGS are
 * kept) and `convertingExposures` counts distinct buyers when every order names its subject; see
 * `SettledOrder.exposureHash` for the fallback when one does not.
 */
export function aggregateNetMarginArms(
  exposures: readonly NetMarginExposure[],
  settledOrders: readonly SettledOrder[],
  refunds: readonly OrderRefund[],
  unitCogsByVariantId: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  options: AggregateNetMarginOptions = {},
): NetMarginArm[] {
  const arms = new Map<string, ArmTotals>();
  const armFor = (variantKey: string): ArmTotals => {
    let totals = arms.get(variantKey);
    if (!totals) {
      totals = {
        weight: undefined,
        subjects: new Set(),
        orders: 0,
        gross: 0n,
        refunded: 0n,
        discount: 0n,
        cogs: 0n,
        netBySubject: new Map(),
        attributedOrders: 0,
        unattributedOrders: 0,
      };
      arms.set(variantKey, totals);
    }
    return totals;
  };
  for (const { variantKey, weight } of options.variants ?? []) {
    armFor(text(variantKey, "variantKey")).weight = weight;
  }

  const subjectVariant = new Map<string, string>();
  for (const exposure of exposures) {
    const variantKey = text(exposure.variantKey, "exposure variantKey");
    const hash = text(exposure.exposureHash, "exposureHash");
    const prior = subjectVariant.get(hash);
    if (prior !== undefined && prior !== variantKey) {
      fail("conflicting_exposure", `subject ${hash} was exposed to ${prior} and ${variantKey}`);
    }
    subjectVariant.set(hash, variantKey);
    armFor(variantKey).subjects.add(hash);
  }

  const orders = dedupe(settledOrders, (o) => text(o.orderId, "orderId"), "conflicting_order");
  const uniqueRefunds = dedupe(refunds, (r) => text(r.refundId, "refundId"), "conflicting_refund");
  const currency =
    options.currencyCode ?? orders[0]?.currencyCode ?? uniqueRefunds[0]?.currencyCode;
  if (currency === undefined)
    fail("missing_currency", "no order, refund or option names a currency");
  const checkCurrency = (code: unknown, what: string) => {
    const value = text(code, `${what} currencyCode`);
    if (value !== currency)
      fail("currency_mismatch", `${what} is in ${value}, expected ${currency}`);
  };
  for (const order of orders) checkCurrency(order.currencyCode, `order ${order.orderId}`);
  const refundsByOrder = new Map<string, bigint>();
  for (const refund of uniqueRefunds) {
    checkCurrency(refund.currencyCode, `refund ${refund.refundId}`);
    const orderId = text(refund.orderId, "refund orderId");
    refundsByOrder.set(
      orderId,
      (refundsByOrder.get(orderId) ?? 0n) + amount(refund.amountCents, "refund amountCents"),
    );
  }

  for (const order of orders) {
    const totals = armFor(text(order.variantKey, "order variantKey"));
    const gross = amount(order.grossRevenueCents, "grossRevenueCents");
    const discount = amount(order.discountCents, "discountCents");
    const refunded = refundsByOrder.get(order.orderId) ?? 0n;
    if (!Array.isArray(order.lines))
      fail("invalid_record", `order ${order.orderId} lines must be an array`);
    let cogs = 0n;
    for (const line of order.lines) {
      const quantity = amount(line.quantity, "line quantity");
      cogs += unitCogs(unitCogsByVariantId, text(line.variantId, "line variantId")) * quantity;
    }
    const net = gross - refunded - discount - cogs;
    if (order.exposureHash === undefined) totals.unattributedOrders += 1;
    else {
      totals.attributedOrders += 1;
      const subject = text(order.exposureHash, "order exposureHash");
      if (!totals.subjects.has(subject)) {
        fail(
          "unexposed_order",
          `order ${order.orderId} names subject ${subject}, which has no ${order.variantKey} exposure`,
        );
      }
      totals.netBySubject.set(subject, (totals.netBySubject.get(subject) ?? 0n) + net);
    }
    totals.orders += 1;
    totals.gross += gross;
    totals.refunded += refunded;
    totals.discount += discount;
    totals.cogs += cogs;
  }

  const sumOfSquares = (totals: ArmTotals): bigint | undefined => {
    if (totals.unattributedOrders > 0) return undefined;
    let squares = 0n;
    for (const net of totals.netBySubject.values()) squares += net * net;
    return squares <= MAX_SAFE ? squares : undefined;
  };
  return [...arms].map(([variantKey, totals]) => {
    if (totals.attributedOrders > 0 && totals.unattributedOrders > 0) {
      fail(
        "mixed_order_attribution",
        `${variantKey} has ${totals.attributedOrders} orders with an exposureHash and ` +
          `${totals.unattributedOrders} without; give every order its exposureHash so buyers can be counted`,
      );
    }
    const subjectsKnown = totals.unattributedOrders === 0;
    const squares = sumOfSquares(totals);
    const amounts = {
      grossRevenueCents: toSafeNumber(totals.gross, `${variantKey} grossRevenueCents`),
      refundedCents: toSafeNumber(totals.refunded, `${variantKey} refundedCents`),
      discountCostCents: toSafeNumber(totals.discount, `${variantKey} discountCostCents`),
      cogsCents: toSafeNumber(totals.cogs, `${variantKey} cogsCents`),
    };
    // Every order is attributed to an exposed subject, so distinct subjects <= exposures by construction.
    if (!subjectsKnown && totals.orders > totals.subjects.size) {
      fail(
        "unattributed_repeat_orders",
        `${variantKey} has ${totals.orders} orders for ${totals.subjects.size} exposures; ` +
          "give every order its exposureHash so repeat buyers can be counted once",
      );
    }
    return {
      variantKey,
      currencyCode: currency,
      ...(totals.weight === undefined ? {} : { weight: totals.weight }),
      exposures: totals.subjects.size,
      orders: totals.orders,
      ...amounts,
      ...(subjectsKnown ? { convertingExposures: totals.netBySubject.size } : {}),
      ...(squares === undefined ? {} : { sumSquaredNetContributionCents: Number(squares) }),
    };
  });
}
