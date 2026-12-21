import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
}));

import { adminApiPath, adminFetch } from "../src/app/admin-fetch";
import Layout from "../src/app/layout";
import { parseBasePath, parseShopifyApiKey, requireBasePath } from "../src/chrome";

const apiKey = "0123456789abcdef0123456789abcdef";
const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}"));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockClear();
});

describe("parseBasePath", () => {
  it.each([undefined, "", "/"])("treats %j as the root mount", (raw) => {
    expect(parseBasePath(raw)).toBe("");
    expect(requireBasePath(raw)).toBe("");
  });

  it.each(["/modules/convert", "/convert", "/a-1/b-2/c3"])("accepts %s", (raw) => {
    expect(parseBasePath(raw)).toBe(raw);
    expect(requireBasePath(raw)).toBe(raw);
  });

  it.each([
    "modules/convert",
    "/modules/convert/",
    "//evil",
    "//evil.example/convert",
    "/modules/../admin",
    "/..",
    "/modules/./convert",
    "/modules//convert",
    "/modules/convert?x=1",
    "/modules/convert#top",
    "/Modules/Convert",
    "/modules/convert ",
    " /modules/convert",
    "/modules\n/convert",
    "/modules/con\u0000vert",
    "/modules%2fconvert",
    "/modules\\convert",
    "https://evil.example/convert",
  ])("rejects %j", (raw) => {
    expect(parseBasePath(raw)).toBeNull();
    expect(() => requireBasePath(raw)).toThrow(/base path/);
  });
});

describe("parseShopifyApiKey", () => {
  it("accepts 32 hex characters, trimmed and lowercased", () => {
    expect(parseShopifyApiKey(apiKey)).toBe(apiKey);
    expect(parseShopifyApiKey(` ${apiKey.toUpperCase()}\n`)).toBe(apiKey);
  });

  it.each([
    undefined,
    "",
    "   ",
    apiKey.slice(1),
    apiKey + "0",
    "g".repeat(32),
    `${apiKey.slice(0, 16)} ${apiKey.slice(17)}`,
    '"><script>alert(1)</script>',
    `${apiKey}"><script>alert(1)</script>`,
  ])("rejects %j", (raw) => {
    expect(parseShopifyApiKey(raw)).toBeUndefined();
  });
});

describe("adminApiPath", () => {
  it("leaves paths unchanged at the root mount", () => {
    expect(adminApiPath("/api/config/plan")).toBe("/api/config/plan");
    vi.stubEnv("NEXT_PUBLIC_CONVERT_BASE_PATH", "");
    expect(adminApiPath("/api/config/plan?tenantId=a")).toBe("/api/config/plan?tenantId=a");
  });

  it("prefixes root-relative paths with the subpath mount", () => {
    vi.stubEnv("NEXT_PUBLIC_CONVERT_BASE_PATH", "/modules/convert");
    expect(adminApiPath("/api/debug/trace-offer")).toBe("/modules/convert/api/debug/trace-offer");
    expect(adminApiPath("api/x")).toBe("api/x");
    expect(adminApiPath("//evil.example/api")).toBe("//evil.example/api");
  });
});

function stubAppBridge(idToken: () => Promise<unknown>) {
  vi.stubGlobal("window", { shopify: { idToken } });
}

const sent = () => {
  const [url, init] = fetchMock.mock.calls[0]!;
  return { url, init: init!, headers: new Headers(init!.headers) };
};

describe("adminFetch", () => {
  it("sends same-origin cookies outside Shopify Admin", async () => {
    vi.stubGlobal("fetch", fetchMock);
    await adminFetch("/api/config/baseline", { cache: "no-store" });
    const { url, init, headers } = sent();
    expect(url).toBe("/api/config/baseline");
    expect(init).toMatchObject({ cache: "no-store", credentials: "same-origin" });
    expect(headers.has("authorization")).toBe(false);
  });

  it("keeps caller credentials and works in a browser without App Bridge", async () => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {});
    vi.stubEnv("NEXT_PUBLIC_CONVERT_BASE_PATH", "/modules/convert");
    await adminFetch("/api/config/plan", { method: "POST", credentials: "include" });
    const { url, init, headers } = sent();
    expect(url).toBe("/modules/convert/api/config/plan");
    expect(init).toMatchObject({ method: "POST", credentials: "include" });
    expect(headers.has("authorization")).toBe(false);
  });

  it("sends the App Bridge session token without cookies inside Shopify Admin", async () => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("NEXT_PUBLIC_CONVERT_BASE_PATH", "/modules/convert");
    stubAppBridge(async () => "eyJhbGciOiJIUzI1NiJ9.eyJkZXN0IjoieCJ9.sig_-");
    await adminFetch("/api/config/apply", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", authorization: "Bearer stale" },
      body: "{}",
    });
    const { url, init, headers } = sent();
    expect(url).toBe("/modules/convert/api/config/apply");
    expect(init).toMatchObject({ method: "POST", credentials: "omit", body: "{}" });
    expect(headers.get("authorization")).toBe("Bearer eyJhbGciOiJIUzI1NiJ9.eyJkZXN0IjoieCJ9.sig_-");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it.each<[string, () => Promise<unknown>]>([
    ["an empty token", async () => ""],
    ["a token with header injection", async () => "abc\r\nx-evil: 1"],
    ["a token with spaces", async () => "abc def"],
    ["an oversized token", async () => "a".repeat(8193)],
    ["a non-string token", async () => ({ token: "abc" })],
    ["a rejected promise", () => Promise.reject(new Error("no session"))],
  ])("falls back to cookies on %s", async (_, idToken) => {
    vi.stubGlobal("fetch", fetchMock);
    stubAppBridge(idToken);
    await adminFetch("/api/debug/trace-offer", { method: "POST" });
    const { init, headers } = sent();
    expect(init.credentials).toBe("same-origin");
    expect(headers.has("authorization")).toBe(false);
  });
});

async function renderLayout() {
  headerMock.mockResolvedValue(new Headers({ "x-nonce": "bm9uY2U=" }));
  return render(await Layout({ children: null }));
}

describe("layout App Bridge tags", () => {
  it("renders no Shopify tags without a valid API key", async () => {
    for (const value of [undefined, "", "not-a-key", '"><script>alert(1)</script>']) {
      vi.stubEnv("CONVERT_SHOPIFY_API_KEY", value);
      const html = await renderLayout();
      expect(html).not.toContain("shopify");
    }
  });

  it("loads App Bridge first with the request nonce when the API key is valid", async () => {
    vi.stubEnv("CONVERT_SHOPIFY_API_KEY", apiKey.toUpperCase());
    const html = await renderLayout();
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
    expect(head).toMatch(
      new RegExp(
        `^<head><meta name="shopify-api-key" content="${apiKey}"/>` +
          `<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js" nonce="bm9uY2U="></script>`,
      ),
    );
  });
});
