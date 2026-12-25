import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getScriptNonceFromHeader } from "next/dist/server/app-render/get-script-nonce-from-header";
import { CONVERT_ADMIN_THEME_SCRIPT_SHA256 } from "../src/chrome";
import { EMBED_QUERY_HEADER } from "../src/embed-header";
import { config, proxy } from "../src/proxy";

afterEach(() => vi.unstubAllEnvs());

/**
 * The embed header value the app receives, or null. Next replaces the request headers with exactly
 * the `x-middleware-override-headers` set, so an unlisted header is deleted, not passed through.
 */
async function forwarded(url: string, init?: { headers?: Record<string, string> }) {
  const response = await proxy(new NextRequest(url, init));
  const overridden = response.headers.get("x-middleware-override-headers");
  expect(overridden).not.toBeNull();
  if (!overridden!.split(",").includes(EMBED_QUERY_HEADER)) return null;
  return response.headers.get(`x-middleware-request-${EMBED_QUERY_HEADER}`);
}

describe("proxy", () => {
  it.each(["/?embedded=1", "/rulesets?a=b&embedded=true"])("flags %s as embedded", async (path) => {
    expect(await forwarded("http://127.0.0.1" + path)).toBe("1");
  });

  it.each(["/", "/?embedded=0", "/?embedded=yes"])("leaves %s standalone", async (path) => {
    expect(await forwarded("http://127.0.0.1" + path)).toBeNull();
  });

  it("drops a caller-supplied embed header", async () => {
    expect(
      await forwarded("http://127.0.0.1/promos", { headers: { [EMBED_QUERY_HEADER]: "1" } }),
    ).toBeNull();
  });

  it("matches pages but not static assets", () => {
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/", "/promos", "/rulesets", "/api/config"]) expect(path).toMatch(matcher);
    for (const path of ["/_next/static/chunk.js", "/_next/image", "/icon.svg"])
      expect(path).not.toMatch(matcher);
    expect(config.matcher).toContain("/");
  });
});

/** The response CSP split into directives, keyed by name. */
function policy(response: Response) {
  const csp = response.headers.get("content-security-policy");
  expect(csp).not.toBeNull();
  return Object.fromEntries(
    csp!.split(";").map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name!, sources];
    }),
  );
}

/** The request header value Next renders with, or null when the proxy did not forward it. */
function forwardedHeader(response: Response, name: string) {
  const overridden = response.headers.get("x-middleware-override-headers")?.split(",") ?? [];
  return overridden.includes(name) ? response.headers.get(`x-middleware-request-${name}`) : null;
}

const page = (url = "http://127.0.0.1/", headers?: Record<string, string>) =>
  proxy(new NextRequest(url, headers ? { headers } : undefined));

describe("proxy security headers", () => {
  it("sends a fresh nonce and the pinned pre-paint hash in script-src", async () => {
    const [first, second] = [await page(), await page()];
    const scripts = policy(first)["script-src"]!;
    const nonce = scripts.find((source) => source.startsWith("'nonce-"))!.slice(7, -1);
    expect(Buffer.from(nonce, "base64")).toHaveLength(16);
    expect(policy(second)["script-src"]).not.toContain(`'nonce-${nonce}'`);
    expect(scripts).toEqual([
      "'self'",
      `'nonce-${nonce}'`,
      `'sha256-${CONVERT_ADMIN_THEME_SCRIPT_SHA256}'`,
    ]);
    expect(policy(first)).toMatchObject({
      "default-src": ["'self'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "object-src": ["'none'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:", "https:"],
      "font-src": ["'self'", "data:"],
      "connect-src": ["'self'"],
    });
  });

  it("forwards the policy so Next stamps the same nonce on its own inline scripts", async () => {
    const response = await page("http://127.0.0.1/", {
      "content-security-policy": "script-src 'nonce-attacker'",
      "x-nonce": "attacker",
    });
    const csp = forwardedHeader(response, "content-security-policy");
    expect(csp).toBe(response.headers.get("content-security-policy"));
    const nonce = getScriptNonceFromHeader(csp!);
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(forwardedHeader(response, "x-nonce")).toBe(nonce);
  });

  it("denies framing by default with frame-ancestors 'none' and X-Frame-Options", async () => {
    const response = await page();
    expect(policy(response)["frame-ancestors"]).toEqual(["'none'"]);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("lists valid configured frame ancestors and drops X-Frame-Options", async () => {
    vi.stubEnv(
      "CONVERT_ADMIN_FRAME_ANCESTORS",
      "https://console.example.com, https://admin.shopify.com/ http://localhost:3000 " +
        "http://evil.example https://*.example.com https://a.example.com/path https://x;y.com",
    );
    const response = await page();
    expect(policy(response)["frame-ancestors"]).toEqual([
      "https://console.example.com",
      "https://admin.shopify.com",
      "http://localhost:3000",
    ]);
    expect(response.headers.has("x-frame-options")).toBe(false);
  });

  it("refuses loopback http frame ancestors in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CONVERT_ADMIN_FRAME_ANCESTORS", "http://localhost:3000,http://127.0.0.1:4000");
    const response = await page();
    expect(policy(response)["frame-ancestors"]).toEqual(["'none'"]);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("allows the Console origin to frame embedded mode only", async () => {
    vi.stubEnv("CONVERT_CONSOLE_URL", "https://console.example.com/stores/convert");
    expect(policy(await page())["frame-ancestors"]).toEqual(["'none'"]);
    const embedded = await page("http://127.0.0.1/promos?embedded=1");
    expect(policy(embedded)["frame-ancestors"]).toEqual(["https://console.example.com"]);
    expect(embedded.headers.has("x-frame-options")).toBe(false);
    vi.stubEnv("CONVERT_ADMIN_EMBEDDED", "1");
    expect(policy(await page())["frame-ancestors"]).toEqual(["https://console.example.com"]);
    vi.stubEnv("CONVERT_CONSOLE_URL", "http://console.example.com");
    expect((await page()).headers.get("x-frame-options")).toBe("DENY");
  });

  it("marks every response private, uncached, unsniffable and free of powerful features", async () => {
    const response = await page("http://127.0.0.1/api/config/plan");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=(), payment=()",
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Authorization");
  });

  it("sends HSTS over https and in production only", async () => {
    const hsts = "max-age=31536000; includeSubDomains";
    expect((await page()).headers.has("strict-transport-security")).toBe(false);
    expect(
      (await page("https://admin.example.com/")).headers.get("strict-transport-security"),
    ).toBe(hsts);
    vi.stubEnv("NODE_ENV", "production");
    expect((await page()).headers.get("strict-transport-security")).toBe(hsts);
  });

  it("leaves Shopify out of the policy without a valid App Bridge API key", async () => {
    for (const value of [undefined, "", "not-a-key", "0123456789abcdef"]) {
      vi.stubEnv("CONVERT_SHOPIFY_API_KEY", value);
      const csp = (await page()).headers.get("content-security-policy")!;
      expect(csp).not.toContain("shopify");
      expect(policy(await page())["connect-src"]).toEqual(["'self'"]);
    }
  });

  it("allows the App Bridge script and Shopify APIs with a valid API key", async () => {
    vi.stubEnv("CONVERT_SHOPIFY_API_KEY", "0123456789abcdef0123456789abcdef");
    const directives = policy(await page());
    expect(directives["script-src"]!.at(-1)).toBe("https://cdn.shopify.com");
    expect(directives["script-src"]!.filter((s) => s.includes("shopify"))).toHaveLength(1);
    expect(directives["connect-src"]).toEqual(["'self'", "https://*.shopify.com"]);
    expect(directives["default-src"]).toEqual(["'self'"]);
  });
});
