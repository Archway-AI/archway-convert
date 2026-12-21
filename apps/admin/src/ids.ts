/** "gid://shopify/Product/123" -> "#123", wherever it appears in the text. Other ids stay as they are. */
export const shortenIds = (text: string) => text.replace(/gid:\/\/shopify\/\w+\/(\d+)/g, "#$1");

/** "gid://shopify/ProductVariant/123" -> "Variant #123". Show the full id in a `title`. */
export const formatVariantId = (id: string) =>
  id.replace(/^gid:\/\/shopify\/ProductVariant\/(\d+)$/, "Variant #$1");
