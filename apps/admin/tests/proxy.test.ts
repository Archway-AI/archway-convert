import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { EMBED_QUERY_HEADER } from "../src/embed-header";
import { config, proxy } from "../src/proxy";

/**
 * The embed header value the app receives, or null. Next replaces the request headers with exactly
 * the `x-middleware-override-headers` set, so an unlisted header is deleted, not passed through.
 */
function forwarded(url: string, init?: { headers?: Record<string, string> }) {
  const response = proxy(new NextRequest(url, init));
  const overridden = response.headers.get("x-middleware-override-headers");
  expect(overridden).not.toBeNull();
  if (!overridden!.split(",").includes(EMBED_QUERY_HEADER)) return null;
  return response.headers.get(`x-middleware-request-${EMBED_QUERY_HEADER}`);
}

describe("proxy", () => {
  it.each(["/?embedded=1", "/rulesets?a=b&embedded=true"])("flags %s as embedded", (path) => {
    expect(forwarded("http://127.0.0.1" + path)).toBe("1");
  });

  it.each(["/", "/?embedded=0", "/?embedded=yes"])("leaves %s standalone", (path) => {
    expect(forwarded("http://127.0.0.1" + path)).toBeNull();
  });

  it("drops a caller-supplied embed header", () => {
    expect(
      forwarded("http://127.0.0.1/promos", { headers: { [EMBED_QUERY_HEADER]: "1" } }),
    ).toBeNull();
  });

  it("matches pages but not static assets", () => {
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/", "/promos", "/rulesets", "/api/config"]) expect(path).toMatch(matcher);
    for (const path of ["/_next/static/chunk.js", "/_next/image", "/icon.svg"])
      expect(path).not.toMatch(matcher);
  });
});
