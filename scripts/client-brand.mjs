// Shared by the Node boundary checker and browser audit. Keep this out of client code.
export const FORBIDDEN_CLIENT_BRAND_RE =
  /\bmagic[\s_-]?story\b|maginestudios|rebuy\s*widget\s*294992/i;

if (!FORBIDDEN_CLIENT_BRAND_RE.source.trim() || FORBIDDEN_CLIENT_BRAND_RE.test("")) {
  throw new Error("Missing repository brand exclusions");
}
