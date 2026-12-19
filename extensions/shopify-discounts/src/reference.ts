import {
  currencyDigits,
  parseFunctionManifest,
  runShopifyFunction,
  runShopifyDeliveryFunction,
  type FunctionManifest,
  type KernelEvaluator,
  type ShopifyDiscountClass,
  type ShopifyFunctionOutput,
  type ShopifyDeliveryFunctionOutput,
} from "@archwayai/convert-functions-bridge";

interface Money {
  amount: string;
  currencyCode: string;
}
interface ShopifyLine {
  id: string;
  quantity: number;
  cost: { amountPerQuantity: Money; totalAmount?: Money };
  merchandise: {
    __typename: "ProductVariant";
    id: string;
    product: {
      id: string;
      hasTags?: readonly { tag: string; hasTag: boolean }[];
      inCollections?: readonly { collectionId: string; isMember: boolean }[];
    };
  };
}
export interface ShopifyCartLinesInput {
  cart: { cost: { subtotalAmount: Money }; lines: readonly ShopifyLine[] };
  discount: {
    discountClasses?: readonly ShopifyDiscountClass[];
    metafield?: { jsonValue: unknown } | null;
  };
}
export interface ShopifyDeliveryOptionsInput extends ShopifyCartLinesInput {
  cart: ShopifyCartLinesInput["cart"] & { deliveryGroups: readonly { id: string }[] };
}

/** Store this JSON on the discount so both targets query every configured filter. */
export function discountConfiguration(manifest: FunctionManifest) {
  const tags = new Set<string>();
  const collectionIds = new Set<string>();
  for (const rule of manifest.rules) {
    if (rule.enabled === false) continue;
    if (rule.excludedTag) tags.add(rule.excludedTag);
    for (const tag of rule.excludedTags ?? []) tags.add(tag);
    if (rule.type === "quantity_break") {
      if (rule.requiredTag) tags.add(rule.requiredTag);
      if (rule.requiredCollectionId) collectionIds.add(rule.requiredCollectionId);
    } else if (rule.type === "bxgy" || (rule.type === "bundle" && "quantity" in rule)) {
      for (const filter of [rule.buyFilter, rule.getFilter]) {
        if (filter?.requiredTag) tags.add(filter.requiredTag);
        if (filter?.requiredCollectionId) collectionIds.add(filter.requiredCollectionId);
      }
    }
  }
  return { manifest, tags: [...tags].toSorted(), collectionIds: [...collectionIds].toSorted() };
}

function minorUnits(money: Money, currency: string, digits: number) {
  if (
    money.currencyCode !== currency ||
    typeof money.amount !== "string" ||
    !/^\d+(\.\d+)?$/.test(money.amount)
  )
    throw new Error("Invalid money");
  const [whole, fraction = ""] = money.amount.split(".");
  if (/[1-9]/.test(fraction.slice(digits))) throw new Error("Fractional minor unit");
  const amount = Number(whole + fraction.slice(0, digits).padEnd(digits, "0"));
  if (!Number.isSafeInteger(amount)) throw new Error("Amount overflow");
  return amount;
}

function decode(input: ShopifyCartLinesInput, mode: "lines" | "delivery") {
  const config = input.discount.metafield?.jsonValue;
  const manifest = parseFunctionManifest(
    config && typeof config === "object" && "manifest" in config ? config.manifest : config,
  );
  const filters = discountConfiguration(manifest);
  const subtotal = input.cart.cost.subtotalAmount;
  const currencyCode = subtotal.currencyCode;
  const digits = currencyDigits(currencyCode);
  // Validate cart subtotal format/currency even when combining discounts make it differ from pre-discount sum.
  minorUnits(subtotal, currencyCode, digits);
  let computedSubtotalCents = 0;
  const lines = input.cart.lines.map(({ id: lineId, quantity, cost, merchandise }) => {
    // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
    if (merchandise.__typename !== "ProductVariant") throw new Error("Unsupported merchandise");
    if (!Number.isSafeInteger(quantity) || quantity < 0) throw new Error("Invalid quantity");
    const product = merchandise.product;
    const tags = new Map((product.hasTags ?? []).map((t) => [t.tag, t.hasTag]));
    const collections = new Map(
      (product.inCollections ?? []).map((c) => [c.collectionId, c.isMember]),
    );
    if (
      filters.tags.some((tag) => typeof tags.get(tag) !== "boolean") ||
      filters.collectionIds.some((id) => typeof collections.get(id) !== "boolean")
    )
      throw new Error("Missing product filter data");
    const unitPrice = minorUnits(cost.amountPerQuantity, currencyCode, digits);
    // Delivery discounts run post-line-discount; use post-discount totalAmount when supplied so $0 GWPs never fund shipping.
    let lineQuantity = quantity;
    let unitPriceCents = unitPrice;
    if (mode === "delivery" && cost.totalAmount !== undefined) {
      const totalCents = minorUnits(cost.totalAmount, currencyCode, digits);
      lineQuantity = quantity > 0 ? 1 : 0;
      unitPriceCents = quantity > 0 ? totalCents : 0;
    }
    const lineAmount = lineQuantity * unitPriceCents;
    computedSubtotalCents += lineAmount;
    if (!Number.isSafeInteger(computedSubtotalCents)) throw new Error("Amount overflow");
    return {
      lineId,
      quantity: lineQuantity,
      variantId: merchandise.id,
      productId: product.id,
      tags: filters.tags.filter((tag) => tags.get(tag)),
      collectionIds: filters.collectionIds.filter((id) => collections.get(id)),
      unitPriceCents,
    };
  });
  return {
    manifest,
    discountClasses: input.discount.discountClasses,
    cart: { currencyCode, subtotalCents: computedSubtotalCents, lines },
  };
}

export function cartLinesDiscountsGenerateRun(
  input: ShopifyCartLinesInput,
  kernel?: KernelEvaluator,
): ShopifyFunctionOutput {
  try {
    const { manifest, discountClasses, cart } = decode(input, "lines");
    const output = runShopifyFunction(manifest, cart, kernel);
    if (!discountClasses) return output;
    const allowed = new Set(discountClasses);
    return {
      operations: output.operations.filter((op) =>
        "productDiscountsAdd" in op ? allowed.has("PRODUCT") : allowed.has("ORDER"),
      ),
    };
  } catch {
    return { operations: [] };
  }
}
export function cartDeliveryOptionsDiscountsGenerateRun(
  input: ShopifyDeliveryOptionsInput,
  kernel?: KernelEvaluator,
): ShopifyDeliveryFunctionOutput {
  try {
    const { manifest, discountClasses, cart } = decode(input, "delivery");
    if (discountClasses && !discountClasses.includes("SHIPPING")) {
      return { operations: [] };
    }
    return runShopifyDeliveryFunction(
      manifest,
      cart,
      input.cart.deliveryGroups.map((group) => group.id),
      kernel,
    );
  } catch {
    return { operations: [] };
  }
}
