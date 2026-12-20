import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { OfferSchema, UNSAFE_TEXT_RE, chargeCents, type PostPurchaseOffer } from "./terms.ts";

export class ShopifyTokenError extends Error {
  override name = "ShopifyTokenError";
}

function encode(data: object): string {
  return Buffer.from(JSON.stringify(data)).toString("base64url");
}

const MIN_SECRET_BYTES = 16;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
/** Changeset tokens expire five minutes after signing. */
export const CHANGESET_TTL_SECONDS = 300;
const MAX_TITLE_LENGTH = 255;

const safeText = (value: string, max: number) =>
  value.length > 0 && value.length <= max && !UNSAFE_TEXT_RE.test(value);

function signature(input: string, secret: string) {
  if (!secret.trim() || Buffer.byteLength(secret, "utf8") < MIN_SECRET_BYTES) {
    throw new ShopifyTokenError("Invalid app secret");
  }
  return createHmac("sha256", secret).update(input).digest();
}

function decode(segment: string) {
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.toString("base64url") !== segment) throw new ShopifyTokenError("Malformed token");
  return bytes;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function claims(segment: string) {
  try {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(decode(segment)),
    );
    if (isObject(value)) return value;
  } catch {
    // Never echo the input or JSON parser diagnostics.
  }
  throw new ShopifyTokenError("Malformed token");
}

function seconds(nowMs: number) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new ShopifyTokenError("Invalid time");
  return Math.floor(nowMs / 1000);
}

export interface ShopifyMoney {
  readonly amount: string;
  readonly currencyCode: string;
}

export interface ShopifyMoneySet {
  readonly shopMoney?: ShopifyMoney | undefined;
  readonly presentmentMoney?: ShopifyMoney | undefined;
}

/** One line of the purchase Shopify signed into the token, with numeric ids widened to GIDs. */
export interface ShopifyInitialPurchaseLine {
  readonly productId: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly totalPriceSet?: ShopifyMoneySet | undefined;
}

export interface ShopifyInitialPurchase {
  readonly referenceId: string;
  readonly customerId?: string | undefined;
  readonly destinationCountryCode?: string | undefined;
  readonly totalPriceSet?: ShopifyMoneySet | undefined;
  readonly lineItems?: readonly ShopifyInitialPurchaseLine[] | undefined;
}

/** A verified inbound post-purchase token: the raw claims plus the parts callers bind to. */
export interface ShopifyPostPurchaseClaims {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly iss: string | undefined;
  readonly sub: string | undefined;
  readonly jti: string | undefined;
  /** `input_data.shop.domain`, lower-cased, without any `https://` prefix. */
  readonly shopDomain: string | undefined;
  readonly initialPurchase: ShopifyInitialPurchase | undefined;
}

export interface VerifyShopifyPostPurchaseTokenOptions {
  readonly expectedReferenceId?: string | undefined;
  /** Requires `input_data.shop.domain` to name this shop (case-insensitive). */
  readonly expectedShopDomain?: string | undefined;
  /** Requires `iss === "shopify"`. */
  readonly requireShopifyIssuer?: boolean | undefined;
  /** Requires `sub` to equal `expectedReferenceId`. */
  readonly requireSubject?: boolean | undefined;
  /** Requires a non-empty string `jti`. */
  readonly requireJti?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly maxAgeSeconds?: number | undefined;
  readonly clockSkewSeconds?: number | undefined;
}

const MAX_LINE_ITEMS = 250;
const MAX_QUANTITY = 10_000;
const MAX_JTI_LENGTH = 256;
const NUMERIC_ID_RE = /^[1-9]\d{0,18}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const AMOUNT_RE = /^\d{1,16}(?:\.\d{1,4})?$/;

function shopifyGid(kind: "Product" | "ProductVariant" | "Customer", value: unknown) {
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== "string") return undefined;
  const prefix = `gid://shopify/${kind}/`;
  const id = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  return NUMERIC_ID_RE.test(id) ? prefix + id : undefined;
}

function money(value: unknown): ShopifyMoney | undefined {
  if (!isObject(value)) return undefined;
  const { amount, currencyCode } = value;
  const text = typeof amount === "number" && Number.isFinite(amount) ? String(amount) : amount;
  return typeof text === "string" &&
    AMOUNT_RE.test(text) &&
    typeof currencyCode === "string" &&
    CURRENCY_RE.test(currencyCode)
    ? { amount: text, currencyCode }
    : undefined;
}

function moneySet(value: unknown): ShopifyMoneySet | undefined {
  if (!isObject(value)) return undefined;
  const shopMoney = money(value.shopMoney);
  const presentmentMoney = money(value.presentmentMoney);
  if (!shopMoney && !presentmentMoney) return undefined;
  return { ...(shopMoney && { shopMoney }), ...(presentmentMoney && { presentmentMoney }) };
}

/**
 * An omitted money set stays `undefined`; a supplied one that does not parse becomes `{}` so callers that check
 * `totalPriceSet !== undefined` still see it was present and decline, rather than treating it as omitted.
 */
function suppliedMoneySet(value: unknown): ShopifyMoneySet | undefined {
  return value === undefined ? undefined : (moneySet(value) ?? {});
}

function lineItem(value: unknown): ShopifyInitialPurchaseLine | undefined {
  if (!isObject(value) || !isObject(value.product)) return undefined;
  const productId = shopifyGid("Product", value.product.id);
  const variant = value.product.variant;
  const variantId = isObject(variant) ? shopifyGid("ProductVariant", variant.id) : undefined;
  const { quantity } = value;
  if (
    !productId ||
    !variantId ||
    typeof quantity !== "number" ||
    !Number.isSafeInteger(quantity) ||
    quantity < 1 ||
    quantity > MAX_QUANTITY
  )
    return undefined;
  const totalPriceSet = suppliedMoneySet(value.totalPriceSet);
  return { productId, variantId, quantity, ...(totalPriceSet && { totalPriceSet }) };
}

/** Throws on a malformed line list instead of silently dropping lines a cart would then be missing. */
function initialPurchase(inputData: unknown): ShopifyInitialPurchase | undefined {
  if (!isObject(inputData) || !isObject(inputData.initialPurchase)) return undefined;
  const purchase = inputData.initialPurchase;
  const { referenceId } = purchase;
  if (typeof referenceId !== "string" || !referenceId) return undefined;
  const customerId = shopifyGid("Customer", purchase.customerId);
  const country = purchase.destinationCountryCode;
  const destinationCountryCode =
    typeof country === "string" && COUNTRY_RE.test(country) ? country : undefined;
  const totalPriceSet = suppliedMoneySet(purchase.totalPriceSet);
  let lineItems: ShopifyInitialPurchaseLine[] | undefined;
  if (purchase.lineItems !== undefined) {
    if (!Array.isArray(purchase.lineItems) || purchase.lineItems.length > MAX_LINE_ITEMS)
      throw new ShopifyTokenError("Malformed purchase");
    lineItems = purchase.lineItems.map((item) => {
      const parsed = lineItem(item);
      if (!parsed) throw new ShopifyTokenError("Malformed purchase");
      return parsed;
    });
  }
  return {
    referenceId,
    ...(customerId && { customerId }),
    ...(destinationCountryCode && { destinationCountryCode }),
    ...(totalPriceSet && { totalPriceSet }),
    ...(lineItems && { lineItems }),
  };
}

function hostname(value: string): string {
  const lower = value.trim().toLowerCase();
  return lower.startsWith("https://") ? lower.slice("https://".length) : lower;
}

/**
 * Verifies a Shopify post-purchase input token (`inputData.token`). A token carrying `changes` is an outbound
 * changeset this app signed with the same secret, never an inbound purchase, and is always refused.
 */
export function verifyShopifyPostPurchaseToken(
  token: string,
  appSecret: string,
  {
    expectedReferenceId,
    expectedShopDomain,
    requireShopifyIssuer = false,
    requireSubject = false,
    requireJti = false,
    nowMs = Date.now(),
    maxAgeSeconds = 300,
    clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
  }: VerifyShopifyPostPurchaseTokenOptions = {},
): ShopifyPostPurchaseClaims {
  const parts = token.split(".");
  const [head, body, mac] = parts;
  if (parts.length !== 3 || !head || !body || !mac) throw new ShopifyTokenError("Malformed token");
  const expected = signature(head + "." + body, appSecret);
  const received = decode(mac);
  if (received.length !== expected.length || !timingSafeEqual(received, expected))
    throw new ShopifyTokenError("Invalid signature");
  if (claims(head).alg !== "HS256") throw new ShopifyTokenError("Unsupported algorithm");
  const payload = claims(body);
  if ("changes" in payload) throw new ShopifyTokenError("Not an input token");
  const { iat, exp, nbf, input_data, iss, sub, jti } = payload;
  const now = seconds(nowMs);
  if (
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat) ||
    iat < 0 ||
    !Number.isSafeInteger(clockSkewSeconds) ||
    clockSkewSeconds < 0 ||
    iat > now + clockSkewSeconds ||
    !Number.isSafeInteger(maxAgeSeconds) ||
    maxAgeSeconds < 0 ||
    now - iat > maxAgeSeconds ||
    (exp !== undefined &&
      (typeof exp !== "number" || !Number.isSafeInteger(exp) || now >= exp + clockSkewSeconds)) ||
    (nbf !== undefined &&
      (typeof nbf !== "number" || !Number.isSafeInteger(nbf) || now + clockSkewSeconds < nbf))
  )
    throw new ShopifyTokenError("Invalid token lifetime");
  if (
    expectedReferenceId !== undefined &&
    (!expectedReferenceId ||
      !isObject(input_data) ||
      !isObject(input_data.initialPurchase) ||
      input_data.initialPurchase.referenceId !== expectedReferenceId)
  )
    throw new ShopifyTokenError("Mismatched purchase reference");
  if (requireShopifyIssuer && iss !== "shopify") throw new ShopifyTokenError("Invalid issuer");
  if (requireSubject && (!expectedReferenceId || sub !== expectedReferenceId))
    throw new ShopifyTokenError("Invalid subject");
  const validJti =
    typeof jti === "string" &&
    jti.length > 0 &&
    jti.length <= MAX_JTI_LENGTH &&
    !UNSAFE_TEXT_RE.test(jti);
  if (requireJti && !validJti) throw new ShopifyTokenError("Invalid token id");
  const shop =
    isObject(input_data) && isObject(input_data.shop) ? input_data.shop.domain : undefined;
  const shopDomain = typeof shop === "string" && shop ? hostname(shop) : undefined;
  if (
    expectedShopDomain !== undefined &&
    (shopDomain === undefined || shopDomain !== hostname(expectedShopDomain))
  )
    throw new ShopifyTokenError("Mismatched shop");
  return {
    payload,
    iss: typeof iss === "string" ? iss : undefined,
    sub: typeof sub === "string" ? sub : undefined,
    jti: validJti ? jti : undefined,
    shopDomain,
    initialPurchase: initialPurchase(input_data),
  };
}

function parseNumericOrGidVariant(id: string) {
  const variantID = Number(/^(?:gid:\/\/shopify\/ProductVariant\/)?([1-9]\d*)$/.exec(id)?.[1]);
  if (!Number.isSafeInteger(variantID)) throw new ShopifyTokenError("Invalid variant");
  return variantID;
}

/** The caller authenticates the offer against its tenant and purchase using verifyOffer first. */
export function signShopifyChangesetJwt({
  apiKey,
  appSecret,
  referenceId,
  offer,
  title = "Post-purchase offer",
  nowMs = Date.now(),
  jti = randomUUID(),
}: {
  apiKey: string;
  appSecret: string;
  referenceId: string;
  offer: PostPurchaseOffer;
  title?: string;
  nowMs?: number;
  jti?: string;
}) {
  if (
    !apiKey.trim() ||
    !referenceId.trim() ||
    !jti.trim() ||
    !safeText(title, MAX_TITLE_LENGTH) ||
    !OfferSchema.safeParse(offer).success ||
    offer.expiresAt <= nowMs ||
    chargeCents(offer) <= 0 ||
    (offer.discountPercent > 0 && !title.trim())
  )
    throw new ShopifyTokenError("Invalid changeset terms");
  const binding = offer.attributeBinding;
  if (binding?.mode === "requires_configuration")
    throw new ShopifyTokenError("Offer requires configuration");
  if (binding?.mode === "inherit_from_cart") {
    const required = binding.requiredKeys ?? [];
    const values = new Map((offer.customAttributes ?? []).map((a) => [a.key, a.value]));
    if (required.length === 0 || !required.every((k) => Boolean(values.get(k)?.trim()))) {
      throw new ShopifyTokenError("Missing required bound attributes");
    }
  }
  const changes = [
    {
      type: "add_variant" as const,
      variantID: parseNumericOrGidVariant(offer.variantId),
      quantity: 1 as const,
      ...(offer.discountPercent > 0
        ? { discount: { value: offer.discountPercent, valueType: "percentage" as const, title } }
        : {}),
    },
    ...(offer.customAttributes?.length
      ? [
          {
            type: "set_metafield" as const,
            namespace: "archway_convert",
            key: `post_purchase_attrs_${offer.stepKey}`,
            value: JSON.stringify(offer.customAttributes),
            valueType: "json_string" as const,
          },
        ]
      : []),
  ];
  const iat = seconds(nowMs);
  const changeset = {
    iss: apiKey,
    jti,
    iat,
    exp: iat + CHANGESET_TTL_SECONDS,
    sub: referenceId,
    changes,
  } as const;
  const input = encode({ alg: "HS256", typ: "JWT" }) + "." + encode(changeset);
  return { token: input + "." + signature(input, appSecret).toString("base64url"), changeset };
}
