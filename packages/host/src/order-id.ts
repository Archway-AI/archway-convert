const SHOPIFY_ORDER_GID_RE = /^gid:\/\/shopify\/Order\/[1-9]\d{0,19}$/;
// `purchase.thank-you.block.render` reports `orderConfirmation.order.id` in this form, for the same order number.
const SHOPIFY_ORDER_IDENTITY_GID_RE = /^gid:\/\/shopify\/OrderIdentity\/([1-9]\d{0,19})$/;
const ARCHWAY_ORDER_GID_RE = /^gid:\/\/archway\/Order\/([0-9A-Za-z][0-9A-Za-z_-]{0,63})$/;
const NUMERIC_RE = /^[1-9]\d{0,19}$/;

function isArchwayOrderGid(raw: string): boolean {
  const suffix = ARCHWAY_ORDER_GID_RE.exec(raw)?.[1];
  if (suffix === undefined) return false;
  return /^\d+$/.test(suffix) ? NUMERIC_RE.test(suffix) : true;
}

export type GidNamespace = "shopify" | "archway";

/**
 * The one canonical order identifier both hosts, the render API, surveys, and orders/create share.
 * `gid://shopify/Order/<numeric>` stays verbatim at the Shopify compatibility wire boundary; Archway-native
 * `gid://archway/Order/<numeric|opaque>` is also kept verbatim and never rewritten into the Shopify namespace.
 * Thank-You's `gid://shopify/OrderIdentity/<numeric>` becomes `gid://shopify/Order/<numeric>`.
 * A bare numeric id takes `namespace` (default `"shopify"`); anything else is refused.
 */
export function normalizeOrderId(
  raw: string,
  namespace: GidNamespace = "shopify",
): string | undefined {
  if (NUMERIC_RE.test(raw)) {
    return namespace === "archway" ? `gid://archway/Order/${raw}` : `gid://shopify/Order/${raw}`;
  }
  const identity = SHOPIFY_ORDER_IDENTITY_GID_RE.exec(raw)?.[1];
  if (identity !== undefined) return `gid://shopify/Order/${identity}`;
  return SHOPIFY_ORDER_GID_RE.test(raw) || isArchwayOrderGid(raw) ? raw : undefined;
}
