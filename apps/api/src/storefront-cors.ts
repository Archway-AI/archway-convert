import type { MiddlewareHandler } from "hono";

/**
 * Browser storefront calls (promos, offers, quizzes, hosted surveys) come from any merchant domain with
 * `credentials: "omit"`. They are authenticated by the signed storefront token plus tenant header, never by origin
 * or cookie, so the origin is `*` and credentials are never allowed. Same security model as `shopifyExtensionCors`.
 */
export const STOREFRONT_CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, X-Tenant-Id, X-Archway-Tenant-Id, X-Archway-Storefront-Token";

export type StorefrontCorsMethods = "POST, OPTIONS" | "GET, POST, OPTIONS";

/**
 * Answers a preflight with 204 and stamps the CORS headers on every other response, including early 400/401/403/
 * 413/429 answers from inner middleware and `onError` 500s. Mount it outermost on the storefront routes.
 */
export function storefrontCors(methods: StorefrontCorsMethods): MiddlewareHandler {
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": methods,
    "access-control-allow-headers": STOREFRONT_CORS_ALLOW_HEADERS,
    "access-control-max-age": "600",
  } as const;
  return async (c, next) => {
    if (c.req.method === "OPTIONS") {
      return c.body(null, 204, { ...headers, "cache-control": "private, no-store" });
    }
    await next();
    for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
    c.res.headers.delete("access-control-allow-credentials");
  };
}
