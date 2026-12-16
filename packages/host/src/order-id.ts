const ORDER_GID_RE = /^gid:\/\/shopify\/Order\/([1-9]\d{0,19})$/;
const NUMERIC_RE = /^[1-9]\d{0,19}$/;

/**
 * The one canonical order identifier both hosts, the render API, surveys, and orders/create share:
 * `gid://shopify/Order/<id>`. A bare numeric id and its GID canonicalize to the same value; anything else is refused.
 */
export function normalizeOrderId(raw: string): string | undefined {
  if (NUMERIC_RE.test(raw)) {
    return `gid://shopify/Order/${raw}`;
  }
  return ORDER_GID_RE.test(raw) ? raw : undefined;
}
