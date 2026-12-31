// Shared by the Node boundary checker, Shopify app checker, and browser audit. Keep this out of client code.
export const FORBIDDEN_CLIENT_BRAND_RE =
  /@archway-ai\/|REPLACE_WITH_|CHANGE_ME|doppler:[^/\s]+\/prd_/i;

if (!FORBIDDEN_CLIENT_BRAND_RE.source.trim() || FORBIDDEN_CLIENT_BRAND_RE.test("")) {
  throw new Error("Missing repository hygiene exclusions");
}
