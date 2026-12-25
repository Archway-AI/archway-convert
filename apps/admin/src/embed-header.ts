/**
 * Request header the proxy sets when the URL carries `?embedded=1`, so the root layout can render
 * the shell-free workspace on the first paint. The proxy strips any caller-supplied copy first.
 */
export const EMBED_QUERY_HEADER = "x-archway-convert-embed-query";

/**
 * The same, for a URL Shopify Admin opened: it names the store and the Admin it is shown in. Another host that frames
 * this admin has no Shopify menu, so the page must keep its own links there.
 */
export const SHOPIFY_QUERY_HEADER = "x-archway-convert-shopify-query";

export const openedByShopify = (search: URLSearchParams) =>
  Boolean(search.get("host")) &&
  /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(search.get("shop") ?? "");
