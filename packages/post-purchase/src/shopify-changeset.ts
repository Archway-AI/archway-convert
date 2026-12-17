import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { OfferSchema, chargeCents, type PostPurchaseOffer } from "./terms.ts";

export class ShopifyTokenError extends Error {
  override name = "ShopifyTokenError";
}

function encode(data: object): string {
  return Buffer.from(JSON.stringify(data)).toString("base64url");
}

const MIN_SECRET_BYTES = 16;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;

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

export function verifyShopifyPostPurchaseToken(
  token: string,
  appSecret: string,
  {
    expectedReferenceId,
    nowMs = Date.now(),
    maxAgeSeconds = 300,
    clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
  }: {
    expectedReferenceId?: string;
    nowMs?: number;
    maxAgeSeconds?: number;
    clockSkewSeconds?: number;
  } = {},
) {
  const parts = token.split(".");
  const [head, body, mac] = parts;
  if (parts.length !== 3 || !head || !body || !mac) throw new ShopifyTokenError("Malformed token");
  const expected = signature(head + "." + body, appSecret);
  const received = decode(mac);
  if (received.length !== expected.length || !timingSafeEqual(received, expected))
    throw new ShopifyTokenError("Invalid signature");
  if (claims(head).alg !== "HS256") throw new ShopifyTokenError("Unsupported algorithm");
  const payload = claims(body);
  const { iat, exp, nbf, input_data } = payload;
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
  return payload;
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
  const changeset = {
    iss: apiKey,
    jti,
    iat: seconds(nowMs),
    sub: referenceId,
    changes,
  } as const;
  const input = encode({ alg: "HS256", typ: "JWT" }) + "." + encode(changeset);
  return { token: input + "." + signature(input, appSecret).toString("base64url"), changeset };
}
