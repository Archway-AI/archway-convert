// Both Shopify extensions bundle separately and import no workspace package, so each carries this file. The copies
// must stay byte-identical; a checkout UI test enforces it.
const PUBLIC_HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NON_PUBLIC_SUFFIX_RE = /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/;

/**
 * The exact `https:` origin of `value`, or undefined. The host must be a public DNS name, so credentials, IP literals
 * (IPv4 in any encoding, IPv6 including IPv4-mapped forms), single-label names, a trailing dot, `localhost` and
 * `.localhost`, `.local`, `.internal`, `.localdomain` and `.home.arpa` names are refused. A Shopify session or input
 * token therefore never reaches a loopback, private, link-local or cloud metadata address.
 */
export function parseApiOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    PUBLIC_HOSTNAME_RE.test(url.hostname) &&
    !NON_PUBLIC_SUFFIX_RE.test(url.hostname)
    ? url.origin
    : undefined;
}
