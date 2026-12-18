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
  tenantSecret: "test-key",
  routes: [route],
} satisfies EdgeMiddlewareOptions;
function request(search = "", headers: Record<string, string> = {}) {
  return new Request("https://example.org/shop" + search, { headers });
}

test("unsigned buckets and assignments match the engine across cookie identities", async () => {
  const decide = createConvertEdgeMiddleware(options);
  const seen = new Set<string>();
  for (let i = 0; i < 64; i++) {
    const subjectToken = "visitor-" + i;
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
  const gated = { ...options, onExposure, qaPreviewSecret: "preview" };
  expect((await createConvertEdgeMiddleware(gated)(request(search))).qaPinned).toBe(false);
  expect(onExposure).toHaveBeenCalledTimes(1);
  const signature = await signQaPreview("preview", "tenant", "hero:test");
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
    { allowQaPin: true, qaPreviewSecret: "qa-secret-123" },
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
