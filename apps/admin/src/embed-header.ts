/**
 * Request header the proxy sets when the URL carries `?embedded=1`, so the root layout can render
 * the shell-free workspace on the first paint. The proxy strips any caller-supplied copy first.
 */
export const EMBED_QUERY_HEADER = "x-archway-convert-embed-query";
