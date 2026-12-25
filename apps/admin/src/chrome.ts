/**
 * Pure Convert Studio chrome helpers: no React or Next imports, so hosts, gateways and tests can
 * use them directly.
 */
import { themePrePaintScriptSha256 } from "@archwayai/ui/persistence";

export { THEME_STORAGE_KEY, themePrePaintScript } from "@archwayai/ui/persistence";

/**
 * Base64 SHA-256 digest of the inline pre-paint script. List it as a `'sha256-<digest>'` CSP source
 * so hosts need no `unsafe-inline`.
 */
export const CONVERT_ADMIN_THEME_SCRIPT_SHA256 = themePrePaintScriptSha256;

const enabled = (value: string | null | undefined) => {
  const flag = value?.trim().toLowerCase();
  return flag === "1" || flag === "true";
};

/**
 * Whether to render the Tier-1 shell-free workspace (no outer sidebar) for hosts such as Commerce
 * GR-16 or Shopify App Bridge that already draw their own navigation.
 *
 * Presentation only: it never grants access, selects a tenant or changes which data is served.
 */
export function parseEmbeddedMode(input: {
  envEmbedded?: string | undefined;
  searchEmbedded?: string | null | undefined;
}): boolean {
  return enabled(input.envEmbedded) || enabled(input.searchEmbedded);
}

/**
 * Validates the optional "Archway Console" return link. Only absolute `https:` URLs without
 * credentials, query or fragment pass; the result is origin + pathname without a trailing slash.
 */
export function parseConsoleReturnUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value?.startsWith("https://") || /[?#\s\\]/.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return undefined;
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * Carries `embedded=1` onto a root-relative in-app href when embedding came from the URL, keeping
 * any other query parameters and the hash. External, protocol-relative and relative hrefs, and
 * hrefs that already enable embedding, are returned unchanged.
 */
export function withEmbeddedQuery(href: string, preserveEmbedded: boolean): string {
  if (!preserveEmbedded || !href.startsWith("/") || href.startsWith("//")) return href;
  const hashAt = href.indexOf("#");
  const hash = hashAt === -1 ? "" : href.slice(hashAt);
  const beforeHash = hashAt === -1 ? href : href.slice(0, hashAt);
  const queryAt = beforeHash.indexOf("?");
  const path = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const query = queryAt === -1 ? "" : beforeHash.slice(queryAt + 1);
  const params = new URLSearchParams(query);
  if (parseEmbeddedMode({ searchEmbedded: params.get("embedded") })) return href;
  if (!params.has("embedded")) return `${path}?${query ? `${query}&` : ""}embedded=1${hash}`;
  params.delete("embedded");
  params.append("embedded", "1");
  return `${path}?${params}${hash}`;
}

const BASE_PATH = /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/;

/**
 * Validates the optional subpath mount, such as `/modules/convert`. Unset, empty and `/` mean the
 * root mount and return `""`. Lowercase slug segments without a trailing slash pass unchanged;
 * anything else returns null.
 */
export function parseBasePath(raw: string | undefined): string | null {
  if (raw === undefined || raw === "" || raw === "/") return "";
  return BASE_PATH.test(raw) ? raw : null;
}

/** {@link parseBasePath}, but throws on a malformed value so a misconfigured mount fails the build. */
export function requireBasePath(raw: string | undefined): string {
  const basePath = parseBasePath(raw);
  if (basePath === null)
    throw new Error(
      "The admin base path must be empty or lowercase segments like /modules/convert",
    );
  return basePath;
}

/**
 * Next writes the base path into links and browser requests at build time, but serves pages from the
 * path set at start time. When the two differ, pages load and then every link and request fails, so
 * the server must not start.
 */
export function requireBuiltBasePath(configured: string, built: unknown): void {
  if (built === configured) return;
  throw new Error(
    `The admin was built for base path ${JSON.stringify(built)} but CONVERT_ADMIN_BASE_PATH is ${JSON.stringify(configured)}. Build again with the same value.`,
  );
}

/** The Shopify app client ID for App Bridge: exactly 32 hex characters, lowercased, or undefined. */
export function parseShopifyApiKey(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value && /^[0-9a-f]{32}$/i.test(value) ? value.toLowerCase() : undefined;
}
