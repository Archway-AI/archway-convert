import { describe, expect, it } from "vitest";
import {
  hasEmailPii,
  hasJwtCredential,
  hasProviderApiKey,
  hasUrlCredentials,
  scanForSecretsOrPii,
} from "../src/schema.ts";

function elapsedMs(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

describe("scanForSecretsOrPii linear-time guarantees", () => {
  it("rejects oversized strings before running any regex, in < 50 ms", () => {
    const huge = "a".repeat(1_000_000);
    let issues: string[] = [];
    expect(elapsedMs(() => (issues = scanForSecretsOrPii(huge)))).toBeLessThan(50);
    expect(issues).toEqual(["$: string exceeds 8192-character security scan limit"]);
  });

  it("scans 60 x 4096-char no-@ strings in < 50 ms", () => {
    const payload = Array.from({ length: 60 }, () => "a".repeat(4096));
    expect(elapsedMs(() => scanForSecretsOrPii(payload))).toBeLessThan(50);
  });

  it("is linear on adversarial email and URL inputs", () => {
    const adversarial = [
      "a".repeat(8000),
      "a@".repeat(4000),
      `${"a.".repeat(4000)}@`,
      `x@${"a.".repeat(4000)}`,
      "a://".repeat(2000),
      `http://${"u".repeat(8000)}`,
      `http://${":".repeat(8000)}`,
    ];
    for (const text of adversarial) {
      expect(elapsedMs(() => hasEmailPii(text))).toBeLessThan(50);
      expect(elapsedMs(() => hasUrlCredentials(text))).toBeLessThan(50);
      expect(elapsedMs(() => scanForSecretsOrPii(text))).toBeLessThan(50);
    }
  });

  it("bounds nesting depth", () => {
    let nested: unknown = "x";
    for (let i = 0; i < 40; i++) nested = { a: nested };
    const issues = scanForSecretsOrPii(nested);
    expect(issues.some((i) => i.includes("exceeds 32-level security scan limit"))).toBe(true);
  });
});

describe("scanner correctness is preserved", () => {
  it.each([
    "jane.doe+tag@example.com",
    "contact: a@b.co now",
    "x_y%z@sub.domain-name.org",
    "a@b..cc",
    "prefix ---@a.bc",
  ])("flags email %s", (text) => {
    expect(hasEmailPii(text)).toBe(true);
    expect(scanForSecretsOrPii(text)).toContain("$: PII detected (email address PII)");
  });

  it.each(["no at sign", "@example.com", "a@b", "a@b.c", "a@.com", "a@b1.23", "a @b.com"])(
    "does not flag non-email %s",
    (text) => {
      expect(hasEmailPii(text)).toBe(false);
    },
  );

  it.each([
    "postgres://user:pass@db.example.com:5432/app",
    "see https://bob:s3cret@example.com",
    "redis+tls://default:hunter2@cache",
  ])("flags URL credentials %s", (text) => {
    expect(hasUrlCredentials(text)).toBe(true);
    expect(scanForSecretsOrPii(text)).toContain(
      "$: plaintext secret detected (URL-embedded credentials)",
    );
  });

  it.each([
    "https://example.com/path",
    "https://user@example.com",
    "https://user:@example.com",
    "https://:pass@example.com",
    "https://example.com/a:b@c",
    "https://example.com:8080/x",
    "://u:p@h",
    "_http://u:p@h",
  ])("does not flag %s", (text) => {
    expect(hasUrlCredentials(text)).toBe(false);
  });

  it("still catches JWTs, API keys, PEM keys and SSNs", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
    expect(scanForSecretsOrPii(jwt).join()).toContain("JWT credential");
    expect(scanForSecretsOrPii("shpat_0123456789abcdef0123").join()).toContain("Shopify Admin");
    expect(scanForSecretsOrPii("sk_live_0123456789abcdef0123").join()).toContain("Stripe");
    expect(scanForSecretsOrPii("AKIAABCDEFGHIJKLMNOP").join()).toContain("AWS access key");
    expect(scanForSecretsOrPii("-----BEGIN RSA PRIVATE KEY-----").join()).toContain("PEM");
    expect(scanForSecretsOrPii("123-45-6789").join()).toContain("US SSN");
    expect(scanForSecretsOrPii("Bearer abcdefghijklmnop1234").join()).toContain("Authorization");
  });

  it("stays fast on dash-separated JWT prefixes", () => {
    expect(elapsedMs(() => scanForSecretsOrPii("eyJ-".repeat(2048)))).toBeLessThan(50);
  });

  it("scans dash-heavy JWT and provider-key adversarial input in < 25 ms", () => {
    for (const text of ["eyJ-".repeat(2048), "sk-ant-".repeat(1024), "a.eyJ".repeat(1600)]) {
      hasJwtCredential(text);
      hasProviderApiKey(text);
      expect(elapsedMs(() => hasJwtCredential(text))).toBeLessThan(25);
      expect(elapsedMs(() => hasProviderApiKey(text))).toBeLessThan(25);
    }
  });

  it.each([
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    "Authorization: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk-",
    "x-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
  ])("still matches JWT %s", (text) => {
    expect(hasJwtCredential(text)).toBe(true);
    expect(scanForSecretsOrPii(text)).toContain("$: plaintext secret detected (JWT credential)");
  });

  it.each([
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.short",
    "xeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx.abcdefghijklmnop",
    "eyJ-".repeat(100),
  ])("does not flag JWT-like %s", (text) => {
    expect(hasJwtCredential(text)).toBe(false);
  });

  it.each([
    "sk-ant-api03-abcdefghijklmnopqrstuv",
    "key=sk-proj-abcdefghijklmnopqrstuvwxyz",
    "xoxb-1234567890-abcdefghij",
    "sk-ant-sk-ant-abcdefghijklmnop",
  ])("still matches provider key %s", (text) => {
    expect(hasProviderApiKey(text)).toBe(true);
    expect(scanForSecretsOrPii(text)).toContain("$: plaintext secret detected (Provider API key)");
  });

  it.each([
    "sk-ant-short",
    "xoxz-1234567890-abcdefghij",
    "task-ant-abcdefghijklmnopqrstuv",
    "sk-ant-".repeat(3),
  ])("does not flag provider-key-like %s", (text) => {
    expect(hasProviderApiKey(text)).toBe(false);
  });
});
