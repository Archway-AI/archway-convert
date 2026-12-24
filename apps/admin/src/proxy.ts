import { NextResponse, type NextRequest } from "next/server";
import { framedStoreResponse, namedStoreRedirect } from "./auth";
import {
  CONVERT_ADMIN_THEME_SCRIPT_SHA256,
  parseConsoleReturnUrl,
  parseEmbeddedMode,
  parseShopifyApiKey,
} from "./chrome";
import { hasBrowserSignInCookieKeysEnv } from "./console-sign-in";
import { EMBED_QUERY_HEADER } from "./embed-header";

const HTTPS_ORIGIN =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?\/?$/;
const LOOPBACK_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?\/?$/;

const RESPONSE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cache-control": "private, no-store",
  vary: "Authorization",
} as const;

function frameAncestor(entry: string, production: boolean) {
  const valid = HTTPS_ORIGIN.test(entry) || (!production && LOOPBACK_ORIGIN.test(entry));
  return valid && URL.canParse(entry) ? new URL(entry).origin : null;
}

/**
 * Origins allowed to frame the admin: every valid `CONVERT_ADMIN_FRAME_ANCESTORS` entry, plus the
 * `CONVERT_CONSOLE_URL` origin in embedded mode. Invalid entries are dropped.
 */
function frameAncestors(embedded: boolean, production: boolean) {
  const entries = (process.env.CONVERT_ADMIN_FRAME_ANCESTORS ?? "").split(/[\s,]+/);
  const consoleUrl = embedded ? parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL) : undefined;
  if (consoleUrl) entries.push(new URL(consoleUrl).origin);
  const origins = entries.map((entry) => frameAncestor(entry, production));
  return [...new Set(origins.filter((origin) => origin !== null))];
}

function contentSecurityPolicy(nonce: string, ancestors: readonly string[]) {
  // React and webpack evaluate code in development builds only.
  const devEval = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  const appBridge = parseShopifyApiKey(process.env.CONVERT_SHOPIFY_API_KEY) !== undefined;
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'sha256-${CONVERT_ADMIN_THEME_SCRIPT_SHA256}'${devEval}${appBridge ? " https://cdn.shopify.com" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    `connect-src 'self'${appBridge ? " https://*.shopify.com" : ""}`,
    `frame-ancestors ${ancestors.length ? ancestors.join(" ") : "'none'"}`,
  ].join("; ");
}

/**
 * What a page whose address names a store gets instead of being drawn, or `null`. A frame cannot sign
 * in, so it gets another answer than the person's own window.
 */
async function namedStoreAnswer(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (request.method !== "GET" || pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
    return null;
  }
  if (/^(iframe|frame|embed|object)$/.test(request.headers.get("sec-fetch-dest") ?? "")) {
    return framedStoreResponse(request, pathname + search);
  }
  const target = await namedStoreRedirect(request, pathname + search);
  return target ? NextResponse.redirect(target, 303) : null;
}

/**
 * Sets the per-request CSP and security headers, and forwards `?embedded=1` to the root layout as
 * a trusted header (presentation only). Next reads the script nonce from the forwarded
 * `content-security-policy` request header and attaches it to its own inline scripts.
 *
 * A page whose address names a store is decided before it is drawn, so that nothing of another store
 * shows: see `namedStoreRedirect` and `framedStoreResponse`.
 */
export async function proxy(request: NextRequest) {
  const production = process.env.NODE_ENV === "production";
  const queryEmbedded = parseEmbeddedMode({
    searchEmbedded: request.nextUrl.searchParams.get("embedded"),
  });
  const embedded =
    queryEmbedded || parseEmbeddedMode({ envEmbedded: process.env.CONVERT_ADMIN_EMBEDDED });
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const ancestors = frameAncestors(embedded, production);
  const csp = contentSecurityPolicy(nonce, ancestors);

  const headers = new Headers(request.headers);
  headers.delete(EMBED_QUERY_HEADER);
  if (queryEmbedded) headers.set(EMBED_QUERY_HEADER, "1");
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const response = (await namedStoreAnswer(request)) ?? NextResponse.next({ request: { headers } });

  response.headers.set("content-security-policy", csp);
  for (const [name, value] of Object.entries(RESPONSE_HEADERS)) response.headers.set(name, value);
  if (hasBrowserSignInCookieKeysEnv()) response.headers.set("vary", "Authorization, Cookie");
  if (!ancestors.length) response.headers.set("x-frame-options", "DENY");
  if (production || request.nextUrl.protocol === "https:")
    response.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  return response;
}

export const config = {
  // Next requires a segment after a basePath for the pattern entry, so "/" covers the mount root.
  matcher: ["/((?!_next/static|_next/image|icon\\.svg|favicon\\.ico).*)", "/"],
};
