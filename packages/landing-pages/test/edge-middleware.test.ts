import { assignExperimentBucket } from "@archwayai/convert-rules-engine";
import { expect, test, vi } from "vitest";
import {
  createConvertEdgeMiddleware,
  createNextEdgeMiddleware,
  verifyExposureHandoff,
  signQaPreview,
  type EdgeMiddlewareOptions,
} from "../src/edge-middleware.ts";

const variants = [
  { variantKey: "base", weight: 35, isHoldout: true, rewritePathname: "/base" },
  { variantKey: "test", weight: 65, isHoldout: false, rewritePathname: "/test" },
];
const route = {
  pathname: "/shop",
  pageKey: "shop",
  experimentKey: "hero",
  canonicalVariantKey: "base",
  variants,
};
const options = {
  tenantId: "tenant",
  tenantSecret: "test-tenant-key-0123456789",
  routes: [route],
} satisfies EdgeMiddlewareOptions;
function request(search = "", headers: Record<string, string> = {}) {
  return new Request("https://example.org/shop" + search, { headers });
}

test("unsigned buckets and assignments match the engine across cookie identities", async () => {
  const decide = createConvertEdgeMiddleware(options);
  const seen = new Set<string>();
  for (let i = 0; i < 64; i++) {
    const subjectToken = "visitor-" + String(i).padStart(4, "0");
    const expected = assignExperimentBucket({
      ...options,
      subjectToken,
      experiment: { experimentId: "hero", status: "running", variants },
    });
    if (!expected.assigned) throw Error("Missing assignment");
    const result = await decide(request("", { cookie: "other=value; __ac_vid=" + subjectToken }));
    expect(result.bucket).toBe(expected.bucket);
    expect(result.variantKey).toBe(expected.variantKey);
    expect(result.responseHeaders.has("set-cookie")).toBe(false);
    expect(result.responseHeaders.get("x-robots-tag")).toBe(expected.isHoldout ? null : "noindex");
    seen.add(expected.variantKey);
  }
  expect(seen.size).toBe(2);
});

test("cookies persist and signed exposures are tenant and visitor bound", async () => {
  const decide = createConvertEdgeMiddleware({
    ...options,
    cookieName: "vid",
    cookieDomain: "example.org",
    maxAgeSeconds: 60,
  });
  const first = await decide(request());
  const cookie = first.responseHeaders.get("set-cookie")!;
  expect(cookie).toMatch(
    /^vid=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Secure; Domain=example.org; Max-Age=60$/,
  );
  const pair = cookie.split(";")[0]!;
  const again = await decide(request("", { cookie: pair }));
  expect(again.bucket).toBe(first.bucket);
  const identity = { ...options, subjectToken: pair.slice(4) };
  const token = first.signedExposureHandoff!;
  expect(await verifyExposureHandoff(token, identity)).toMatchObject({
    experimentKey: "hero",
    variantKey: first.variantKey,
    isHoldout: first.variantKey === "base",
    issuedAt: expect.any(Number),
  });
  expect(await verifyExposureHandoff(token, { ...identity, tenantId: "other" })).toBeNull();
  expect(await verifyExposureHandoff(token, { ...identity, subjectToken: "other" })).toBeNull();
  expect(await verifyExposureHandoff("A" + token, identity)).toBeNull();
});

test("QA requires explicit authorization and never emits an exposure", async () => {
  const onExposure = vi.fn();
  const search = "?experiment=hero:test";
  const gated = { ...options, onExposure, qaPreviewSecret: "preview-secret-0123456789" };
  expect((await createConvertEdgeMiddleware(gated)(request(search))).qaPinned).toBe(false);
  expect(onExposure).toHaveBeenCalledTimes(1);
  const signature = await signQaPreview(gated.qaPreviewSecret, "tenant", "hero:test");
  for (const result of [
    await createConvertEdgeMiddleware(gated)(request(search + "&qaSignature=" + signature)),
    await createConvertEdgeMiddleware({ ...options, onExposure, allowQaPin: true })(
      request(search),
    ),
  ]) {
    expect(result).toMatchObject({ qaPinned: true, rewritePathname: "/test" });
    expect(result.signedExposureHandoff).toBeUndefined();
    expect(result.responseHeaders.has("x-convert-exposure")).toBe(false);
  }
  expect(onExposure).toHaveBeenCalledTimes(1);
});

test("adapter preserves search and origin while targeting eligible traffic", async () => {
  const targeting = {
    utm: { campaign: ["launch"] },
    countries: ["CA"],
    devices: ["mobile"],
    referrerHosts: ["ads.example.org"],
  } as const;
  const handler = createNextEdgeMiddleware({
    ...options,
    countryHeader: "cf-ipcountry",
    routes: [{ pathname: "/shop", pageKey: "ad", targeting, rewritePathname: "/promo" }],
  });
  const original = request("?utm_campaign=launch", {
    referer: "https://ads.example.org/path",
    "user-agent": "Mobile",
    "cf-ipcountry": "ca",
  });
  const result = await handler(original);
  expect(result.rewriteUrl?.href).toBe("https://example.org/promo?utm_campaign=launch");
  expect(original.url).toContain("/shop?");
  expect(result.headers.get("x-convert-page-key")).toBe("ad");
  expect(result.headers.get("vary")).toContain("Referer");
  expect((await handler(request())).rewriteUrl).toBeNull();
});

test.each([
  [9999, 800],
  [0, 1],
])("aborts a non-cooperative hook after clamping %i", async (timeoutMs, limit) => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    const handler = createConvertEdgeMiddleware({
      ...options,
      timeoutMs,
      fetchRemoteDecision: (_request, abort) => {
        signal = abort;
        return new Promise<never>(() => {});
      },
    });
    const result = handler(request());
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ action: "pass", failOpen: true });
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("remote errors and unconfigured variants fail open", async () => {
  for (const fetchRemoteDecision of [
    async () => {
      throw Error("offline");
    },
    async () => ({ variantKey: "unknown" }),
  ]) {
    expect(
      await createConvertEdgeMiddleware({ ...options, fetchRemoteDecision })(request()),
    ).toMatchObject({ action: "pass", failOpen: true });
  }
});

test("remote decisions use configured paths and the adapter splits cookies from headers", async () => {
  const handler = createNextEdgeMiddleware({
    ...options,
    fetchRemoteDecision: async () => ({ variantKey: "test" }),
  });
  const result = await handler(request());
  expect(result.rewriteUrl?.pathname).toBe("/test");
  expect(result.cookies[0]).toMatch(/^__ac_vid=/);
  expect(result.headers.has("set-cookie")).toBe(false);
  expect(result.headers.get("x-convert-experiment")).toBe("hero");
  expect(result.headers.get("x-convert-variant")).toBe("test");
  expect(result.headers.get("x-robots-tag")).toBe("noindex");
});

test("direct requests for alternate documents receive noindex without an exposure", async () => {
  const decide = createConvertEdgeMiddleware(options);
  for (const method of ["GET", "HEAD"]) {
    const direct = await decide(new Request("https://example.org/test", { method }));
    expect(direct.action).toBe("pass");
    expect(direct.responseHeaders.get("x-robots-tag")).toBe("noindex");
    expect(direct.signedExposureHandoff).toBeUndefined();
  }
});

test("invalid weights, cookie directives and external paths fail during setup", () => {
  for (const overrides of [
    { cookieDomain: "example.org; Secure" },
    { tenantId: "a\0b" },
    { allowQaPin: true, qaPreviewSecret: "qa-secret-0123456789" },
    { routes: [{ ...route, variants: [variants[0]!] }] },
    {
      routes: [{ ...route, rewritePathname: "/both" }],
    } as unknown as Partial<EdgeMiddlewareOptions>,
    { routes: [{ pathname: "/shop", pageKey: "ad", rewritePathname: "//example.org" }] },
    { routes: [{ pathname: "/shop", pageKey: "ad", rewritePathname: "/a/%2e%2e/b" }] },
  ]) {
    expect(() => createConvertEdgeMiddleware({ ...options, ...overrides })).toThrow();
  }
});

test("device detection handles Mobile Android in linear time, countryHeader overrides default, and verifyExposureHandoff rejects blank subject", async () => {
  const decide = createConvertEdgeMiddleware({
    ...options,
    countryHeader: "cf-ipcountry",
    routes: [
      {
        pathname: "/promo",
        pageKey: "promo",
        rewritePathname: "/promo-ca-mobile",
        targeting: { countries: ["CA"], devices: ["mobile"] },
      },
    ],
  });
  const ua = `Mozilla/5.0 (Mobile; ${"Android ".repeat(500)}Pixel)`;
  const res = await decide(
    new Request("https://example.org/promo", {
      headers: {
        "user-agent": ua,
        "x-vercel-ip-country": "US",
        "cf-ipcountry": "CA",
      },
    }),
  );
  expect(res.action).toBe("rewrite");
  if (res.action === "rewrite") {
    expect(res.rewritePathname).toBe("/promo-ca-mobile");
  }
  expect(
    await verifyExposureHandoff("   ", {
      tenantSecret: options.tenantSecret,
      tenantId: options.tenantId,
      subjectToken: "   ",
    }),
  ).toBeNull();
  expect(
    await verifyExposureHandoff("1~a~0~1~sig", {
      tenantSecret: options.tenantSecret,
      tenantId: options.tenantId,
      subjectToken: "bad\0token",
    }),
  ).toBeNull();
});

test("exposure handoffs expire after maxAgeSeconds and reject future-dated tokens", async () => {
  const decide = createConvertEdgeMiddleware({
    ...options,
    signExposureHandoff: true,
    cookieName: "vid",
    maxAgeSeconds: 60,
  } as EdgeMiddlewareOptions);
  const first = await decide(request());
  const subjectToken = first.responseHeaders.get("set-cookie")!.split(";")[0]!.slice(4);
  const identity = { ...options, subjectToken };
  const token = first.signedExposureHandoff!;
  const issuedAt = Number(token.split("~")[3]);
  const at = (seconds: number) => ({ now: () => (issuedAt + seconds) * 1000 });
  expect(await verifyExposureHandoff(token, identity, at(86_400))).not.toBeNull();
  expect(await verifyExposureHandoff(token, identity, at(86_401))).toBeNull();
  expect(
    await verifyExposureHandoff(token, identity, { ...at(120), maxAgeSeconds: 60 }),
  ).toBeNull();
  expect(await verifyExposureHandoff(token, identity, at(-3600))).toBeNull();
  // A non-finite clock must fail closed instead of slipping past the age comparisons.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(await verifyExposureHandoff(token, identity, { now: () => bad })).toBeNull();
  }
  await expect(verifyExposureHandoff(token, identity, { maxAgeSeconds: -1 })).rejects.toThrow(
    RangeError,
  );
});

test("a landing-page country list never matches a request without a country header", async () => {
  const handler = createNextEdgeMiddleware({
    ...options,
    countryHeader: "cf-ipcountry",
    routes: [
      {
        pathname: "/shop",
        pageKey: "ca",
        targeting: { countries: ["CA"] },
        rewritePathname: "/ca",
      },
    ],
  });
  expect((await handler(request("", { "cf-ipcountry": "CA" }))).rewriteUrl).not.toBeNull();
  expect((await handler(request())).rewriteUrl).toBeNull();
  expect((await handler(request("", { "cf-ipcountry": " " }))).rewriteUrl).toBeNull();
  expect((await handler(request("", { "cf-ipcountry": "US" }))).rewriteUrl).toBeNull();
});

test("secrets must be at least 16 bytes and the QA secret must differ from the tenant secret", async () => {
  for (const overrides of [
    { tenantSecret: "short-secret" },
    { tenantSecret: "0123456789abcde" },
    { qaPreviewSecret: "short" },
    { qaPreviewSecret: options.tenantSecret },
  ]) {
    expect(() => createConvertEdgeMiddleware({ ...options, ...overrides })).toThrow();
  }
  // Exactly 16 bytes, counted in UTF-8 rather than UTF-16 units.
  expect(() =>
    createConvertEdgeMiddleware({ ...options, tenantSecret: "0123456789abcdef" }),
  ).not.toThrow();
  expect(() => createConvertEdgeMiddleware({ ...options, tenantSecret: "€€€€€€" })).not.toThrow();
  await expect(signQaPreview("short", "tenant", "hero:test")).rejects.toThrow(/16 bytes/);
  await expect(
    verifyExposureHandoff("x", { tenantId: "tenant", tenantSecret: "short", subjectToken: "s" }),
  ).rejects.toThrow(/16 bytes/);
});

test("signed QA previews carry a covered expiry and stop pinning once it passes", async () => {
  const qaPreviewSecret = "preview-secret-0123456789";
  const decide = createConvertEdgeMiddleware({ ...options, qaPreviewSecret });
  const pin = "?experiment=hero:test&qaSignature=";
  const pinned = async (signature: string) => (await decide(request(pin + signature))).qaPinned;

  const fresh = await signQaPreview(qaPreviewSecret, "tenant", "hero:test");
  const [exp, mac] = fresh.split(".");
  expect(Number(exp) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(3600);
  expect(await pinned(fresh)).toBe(true);
  // Without an expiry, with a tampered expiry, or past it, the link never pins.
  expect(await pinned(mac!)).toBe(false);
  expect(await pinned(Number(exp) + 60 + "." + mac)).toBe(false);
  const expired = await signQaPreview(qaPreviewSecret, "tenant", "hero:test", {
    ttlSeconds: 60,
    now: () => Date.now() - 61_000,
  });
  expect(await pinned(expired)).toBe(false);
  const future = await signQaPreview(qaPreviewSecret, "tenant", "hero:test", {
    ttlSeconds: 60,
    now: () => Date.now() + 8 * 86_400_000,
  });
  expect(await pinned(future)).toBe(false);
  await expect(
    signQaPreview(qaPreviewSecret, "tenant", "hero:test", { ttlSeconds: 8 * 86_400 }),
  ).rejects.toThrow(RangeError);
  await expect(
    signQaPreview(qaPreviewSecret, "tenant", "hero:test", { ttlSeconds: 0 }),
  ).rejects.toThrow(RangeError);
});

test("country targeting requires an explicit countryHeader and never falls back to another platform", async () => {
  const routes = [
    { pathname: "/shop", pageKey: "ca", targeting: { countries: ["CA"] }, rewritePathname: "/ca" },
  ];
  expect(() => createConvertEdgeMiddleware({ ...options, routes })).toThrow(/countryHeader/);
  expect(() =>
    createConvertEdgeMiddleware({ ...options, countryHeader: "cf ipcountry", routes }),
  ).toThrow(/countryHeader/);
  const decide = createConvertEdgeMiddleware({
    ...options,
    countryHeader: "x-vercel-ip-country",
    routes,
  });
  expect((await decide(request("", { "cf-ipcountry": "CA" }))).action).toBe("pass");
  expect((await decide(request("", { "x-vercel-ip-country": "CA" }))).action).toBe("rewrite");
  const plain = createConvertEdgeMiddleware(options);
  expect((await plain(request())).responseHeaders.get("vary")).toBe("Cookie, User-Agent, Referer");
});

test.each(["/test", "/test/", "//test", "/test//", "/%74est", "/t%65st/", "///test"])(
  "marks the alternate document %s noindex",
  async (path) => {
    const direct = await createConvertEdgeMiddleware(options)(
      new Request("https://example.org" + path),
    );
    expect(direct.action).toBe("pass");
    expect(direct.responseHeaders.get("x-robots-tag")).toBe("noindex");
  },
);

test.each([
  "short",
  "a".repeat(129),
  "visitor 0001",
  "visitor;0001",
  ".visitor-0001",
  "visitor%0001",
])("replaces the unsafe visitor cookie %s with a fresh UUID", async (value) => {
  const result = await createConvertEdgeMiddleware(options)(
    request("", { cookie: "__ac_vid=" + value }),
  );
  expect(result.responseHeaders.get("set-cookie")).toMatch(
    /^__ac_vid=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12};/,
  );
});
