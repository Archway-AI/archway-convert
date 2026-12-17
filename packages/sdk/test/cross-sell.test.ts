import { expect, it, vi } from "vitest";
import type { Ruleset } from "@archwayai/convert-rules-engine/types";
import {
  buildCrossSellLine,
  createConvertApiClient,
  resolveCrossSellOffers,
} from "../src/core/cross-sell.js";

const context = { cart: { subtotalCents: 1000, currencyCode: "USD", lines: [] } };
const attributes = [{ key: "_campaign", value: "holiday" }];
const candidate = {
  variantId: "v1",
  actionType: "static_variants",
  sourceRuleId: "rule",
  score: 1,
  customAttributes: attributes,
} as const;
const ruleset: Ruleset = {
  id: "cart",
  name: "Cart",
  version: 1,
  enabled: true,
  rules: [
    {
      id: "rule",
      match: "all",
      conditions: [{ type: "cart_subtotal", minCents: 1000 }],
      action: { type: "static_variants", variantIds: ["v1", "v2"], customAttributes: attributes },
    },
  ],
};

it("evaluates cart rules and enriches the first offer without changing ranking", () => {
  const metadata = { title: "Pouch", priceCents: 1200 };
  const input = { ruleset, context, maxItems: 1, catalogMetadata: { v1: metadata } };
  expect(resolveCrossSellOffers(input)).toEqual([{ ...candidate, metadata }]);
  expect(
    resolveCrossSellOffers({
      ...input,
      context: { cart: { ...context.cart, subtotalCents: 999 } },
    }),
  ).toEqual([]);
});

it("builds Storefront line inputs with rule attributes and an optional plan", () => {
  expect(buildCrossSellLine(candidate)).toStrictEqual({
    merchandiseId: "v1",
    quantity: 1,
    attributes,
  });
  expect(buildCrossSellLine(candidate, 2, "monthly")).toStrictEqual({
    merchandiseId: "v1",
    quantity: 2,
    attributes,
    sellingPlanId: "monthly",
  });
  expect(() => buildCrossSellLine(candidate, 0.5)).toThrow(RangeError);
});

const options = { baseUrl: "https://convert.example/", tenantId: "tenant" };
const request = { rulesetId: "cart", context };

it("requests tenant offers and keeps server order even if scores differ", async () => {
  const first = { ...candidate, variantId: "v2", score: 0.1 };
  const fetch = vi.fn(async () => Response.json({ candidates: [first, candidate] }));
  const candidates = await createConvertApiClient({ ...options, fetch }).fetchOffers(request);
  expect(fetch).toHaveBeenCalledWith(
    "https://convert.example/v1/offers",
    expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ "x-tenant-id": "tenant" }),
      body: JSON.stringify(request),
    }),
  );
  expect(resolveCrossSellOffers({ candidates })).toEqual([first, candidate]);
  expect(resolveCrossSellOffers({ candidates, maxItems: 0 })).toEqual([]);
});

it.each([
  async () => Response.json({ offers: [candidate] }, { status: 503 }),
  async () => Response.json({ offers: [{ ...candidate, customAttributes: [null] }] }),
  async () => new Response("invalid json"),
  async () => {
    throw new Error("offline");
  },
])("fails open on HTTP, schema, parse or transport errors", async (fetch) => {
  expect(await createConvertApiClient({ ...options, fetch }).fetchOffers(request)).toEqual([]);
});

it("aborts at the deadline and returns even if transport ignores cancellation", async () => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | null | undefined;
    const client = createConvertApiClient({
      ...options,
      timeoutMs: 25,
      fetch: (_url, init) => {
        signal = init?.signal;
        return new Promise<Response>(() => {});
      },
    });
    const result = client.fetchOffers(request);
    await vi.advanceTimersByTimeAsync(25);
    expect(signal?.aborted).toBe(true);
    expect(await result).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("honors explicit excludeVariantIds even when excludeInCart is false and deduplicates before limiting", () => {
  const second = { ...candidate, variantId: "v2" };
  const third = { ...candidate, variantId: "v3" };
  const input = {
    candidates: [candidate, second, { ...second, score: 20 }, third],
    excludeVariantIds: ["v1"],
    maxItems: 2,
  };
  expect(resolveCrossSellOffers(input)).toEqual([second, third]);
  expect(resolveCrossSellOffers({ ...input, excludeInCart: false })).toEqual([second, third]);
});

it("ignores inherited metadata and rejects invalid limits and blank selling plans", () => {
  const reserved = { ...candidate, variantId: "constructor" };
  expect(resolveCrossSellOffers({ candidates: [reserved], catalogMetadata: {} })).toStrictEqual([
    reserved,
  ]);
  for (const maxItems of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => resolveCrossSellOffers({ candidates: [candidate], maxItems })).toThrow(RangeError);
  }
  expect(() => buildCrossSellLine(candidate, 1, " ")).toThrow(RangeError);
});

it("normalizes nullable fields and skips only invalid offers", async () => {
  const fetch = async () =>
    Response.json({
      offers: [
        null,
        { ...candidate, discountPercent: 101 },
        { ...candidate, discountPercent: -1 },
        {
          ...candidate,
          badge: null,
          discountPercent: null,
          priceDeltaCents: null,
          upgradeFromVariantId: null,
        },
        { ...candidate, discountPercent: 100 },
      ],
    });
  expect(await createConvertApiClient({ ...options, fetch }).fetchOffers(request)).toStrictEqual([
    candidate,
    { ...candidate, discountPercent: 100 },
  ]);
});

it("validates configuration and cancels error bodies", async () => {
  expect(() => createConvertApiClient({ ...options, tenantId: " " })).toThrow(RangeError);
  expect(() => createConvertApiClient({ ...options, baseUrl: "" })).toThrow(RangeError);
  const cancel = vi.fn();
  const fetch = async () => new Response(new ReadableStream({ cancel }), { status: 503 });
  expect(await createConvertApiClient({ ...options, fetch }).fetchOffers(request)).toEqual([]);
  expect(cancel).toHaveBeenCalledOnce();
});

it("forwards headers and promptly aborts a pending request without serializing its signal", async () => {
  const controller = new AbortController();
  const fetch = vi.fn(
    (_url: string | URL | Request, _init?: RequestInit) => new Promise<Response>(() => {}),
  );
  const client = createConvertApiClient({ ...options, fetch, headers: { "x-request-id": "test" } });
  const result = client.fetchOffers({
    ...request,
    headers: { "x-locale": "en" },
    signal: controller.signal,
  });
  controller.abort();
  const init = fetch.mock.calls[0]?.[1];
  expect(init?.signal?.aborted).toBe(true);
  expect(init?.headers).toMatchObject({ "x-request-id": "test", "x-locale": "en" });
  expect(init?.body).toBe(JSON.stringify(request));
  expect(await result).toEqual([]);
  expect(await client.fetchOffers(request, controller.signal)).toEqual([]);
  expect(fetch).toHaveBeenCalledOnce();
});

it("uses the default timeout for NaN and absorbs a late AbortError", async () => {
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const aborted = vi.fn();
    const client = createConvertApiClient({
      ...options,
      timeoutMs: NaN,
      fetch: (_url, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted();
            setImmediate(() => reject(new DOMException("Timed out", "AbortError")));
          });
        }),
    });
    const result = client.fetchOffers(request);
    await vi.advanceTimersByTimeAsync(1999);
    expect(aborted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual([]);
    expect(aborted).toHaveBeenCalledOnce();
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", unhandled);
    vi.useRealTimers();
  }
});

it("fetches projected storefront promos, strips any leaked slot ref, and fails open on invalid responses", async () => {
  const promoBar = {
    kind: "promo_bar",
    config: {
      key: "bar_ship",
      enabled: true,
      messages: ["Add {remaining} for free shipping"],
      completedMessage: "Free shipping unlocked!",
      freeShippingThresholdCents: 5000,
      currencyCode: "USD",
    },
    countdown: { mode: "fixed", endsAtIso: "2027-01-01T00:00:00Z" },
  };
  const promoOverlay = {
    kind: "promo_overlay",
    config: {
      key: "overlay_welcome",
      enabled: true,
      heading: "10% off",
      triggers: [{ type: "exit_intent" }],
      leadCapture: {
        channels: ["email"],
        consentRequired: true,
        consentText: "Agree",
        campaignsWebhookSlotRef: "doppler:secret/should-strip",
      },
    },
  };
  const fetch = vi.fn(async () =>
    Response.json({
      promos: [
        promoBar,
        promoOverlay,
        { kind: "promo_bar", config: { key: "bad", enabled: true } },
      ],
    }),
  );
  const promos = await createConvertApiClient({ ...options, fetch }).fetchPromos({
    subjectToken: "visitor_1",
    kind: "promo_bar",
  });
  expect(fetch).toHaveBeenCalledWith(
    "https://convert.example/v1/promos",
    expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ "x-tenant-id": "tenant" }),
      body: JSON.stringify({ subjectToken: "visitor_1", kind: "promo_bar" }),
    }),
  );
  expect(promos).toHaveLength(2);
  expect(promos[0]).toEqual(promoBar);
  expect(promos[1]?.kind === "promo_overlay" && promos[1].config.leadCapture).not.toHaveProperty(
    "campaignsWebhookSlotRef",
  );

  for (const badFetch of [
    async () => Response.json({ error: "down" }, { status: 503 }),
    async () => new Response("not json"),
    async () => {
      throw new Error("offline");
    },
  ]) {
    expect(await createConvertApiClient({ ...options, fetch: badFetch }).fetchPromos()).toEqual([]);
  }
});
