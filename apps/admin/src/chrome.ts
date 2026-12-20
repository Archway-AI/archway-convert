/**
 * Pure Convert Studio chrome helpers: no React or Next imports, so hosts, gateways and tests can
 * use them directly.
 */
import { sidebarPrePaintScriptSha256, themePrePaintScriptSha256 } from "@archwayai/ui/persistence";

export {
  SIDEBAR_STORAGE_KEY,
  THEME_STORAGE_KEY,
  sidebarPrePaintScript,
  themePrePaintScript,
} from "@archwayai/ui/persistence";

/** CSP `'sha256-…'` sources for the two inline pre-paint scripts, so hosts need no `unsafe-inline`. */
export const CONVERT_ADMIN_THEME_SCRIPT_SHA256 = themePrePaintScriptSha256;
export const CONVERT_ADMIN_SIDEBAR_SCRIPT_SHA256 = sidebarPrePaintScriptSha256;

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
