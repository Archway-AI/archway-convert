import {
  currencyDigits,
  parseFunctionManifest,
  runShopifyFunction,
  runShopifyDeliveryFunction,
  type FunctionManifest,
  type KernelEvaluator,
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
  cost: { amountPerQuantity: Money };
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
  discount: { metafield?: { jsonValue: unknown } | null };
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
    if (rule.type === "bxgy" || (rule.type === "bundle" && "quantity" in rule)) {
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

function decode(input: ShopifyCartLinesInput) {
  const config = input.discount.metafield?.jsonValue;
  const manifest = parseFunctionManifest(
    config && typeof config === "object" && "manifest" in config ? config.manifest : config,
  );
  const filters = discountConfiguration(manifest);
  const subtotal = input.cart.cost.subtotalAmount;
  const currencyCode = subtotal.currencyCode;
  const digits = currencyDigits(currencyCode);
  const lines = input.cart.lines.map(({ id: lineId, quantity, cost, merchandise }) => {
    // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
    if (merchandise.__typename !== "ProductVariant") throw new Error("Unsupported merchandise");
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
    return {
      lineId,
      quantity,
      variantId: merchandise.id,
      productId: product.id,
      tags: filters.tags.filter((tag) => tags.get(tag)),
      collectionIds: filters.collectionIds.filter((id) => collections.get(id)),
      unitPriceCents: minorUnits(cost.amountPerQuantity, currencyCode, digits),
    };
  });
  return {
    manifest,
    cart: { currencyCode, subtotalCents: minorUnits(subtotal, currencyCode, digits), lines },
  };
}

export function cartLinesDiscountsGenerateRun(
  input: ShopifyCartLinesInput,
  kernel?: KernelEvaluator,
): ShopifyFunctionOutput {
  try {
    const { manifest, cart } = decode(input);
    return runShopifyFunction(manifest, cart, kernel);
  } catch {
    return { operations: [] };
  }
}
export function cartDeliveryOptionsDiscountsGenerateRun(
  input: ShopifyDeliveryOptionsInput,
  kernel?: KernelEvaluator,
): ShopifyDeliveryFunctionOutput {
  try {
    const { manifest, cart } = decode(input);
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
