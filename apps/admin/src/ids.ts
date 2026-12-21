/**
 * "gid://shopify/Product/123" -> "#123", wherever it stands as a whole word in a sentence or list.
 * Other ids, such as "gid://shopify/Product/123abc", stay as they are.
 */
export const shortenIds = (text: string) =>
  text.replace(/(?<![^\s(,])gid:\/\/shopify\/\w+\/(\d+)(?![^\s),;])/g, "#$1");

/** "gid://shopify/ProductVariant/123" -> "Variant #123". Show the full id in a `title`. */
export const formatVariantId = (id: string) =>
  id.replace(/^gid:\/\/shopify\/ProductVariant\/(\d+)$/, "Variant #$1");
