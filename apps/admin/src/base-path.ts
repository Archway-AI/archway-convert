/**
 * Zero-dependency base-path validation shared by client chrome, Next.js startup preflight,
 * and deployment verification scripts.
 */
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
