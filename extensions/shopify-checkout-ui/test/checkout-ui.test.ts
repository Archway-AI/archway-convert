import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCheckoutClient,
  mountCheckout,
  mountThankYou,
  mountOrderStatus,
  parseCheckoutBlock,
  parseFollowUp,
  type CheckoutBlock,
  type RenderRequest,
  type FollowUp,
} from "../src/index.ts";

const tenantId = "00000000-0000-4000-b000-000000000001";
const slot = "after_details";
const orderId = "gid://shopify/Order/12";
const request: RenderRequest = {
  tenantId,
  slot,
  cartToken: "basket",
  orderId,
  cartLines: [],
  subtotalCents: 0,
  countryCode: "US",
  currencyCode: "USD",
};
const callout: CheckoutBlock = {
  type: "callout_banner",
  blockKey: "trust",
  title: "Shipping",
  body: "Free delivery",
  tone: "info",
};
const upsell: CheckoutBlock = {
  type: "upsell_offer",
  blockKey: "addon",
  heading: "Add a bag?",
  ctaLabel: "Add",
  offers: [{ variantId: "bag", customAttributes: [{ key: "size", value: "small" }] }],
};
const surveyKey = "source";
const key = { tenantId, surveyKey, orderId };
const survey: CheckoutBlock = {
  type: "survey_card",
  blockKey: "question",
  surveyKey,
  prompt: "How did you find us?",
  options: [
    { key: "social", label: "Social" },
    { key: "friend", label: "Friend" },
  ],
  allowOther: true,
};
const followUp: FollowUp = {
  parentOptionKey: "social",
  prompt: "Which network?",
  options: [{ key: "video", label: "Video" }],
  allowFreeText: true,
};
const apiBaseUrl = "https://api.example.com";
const sign = vi.fn(async () => "v1=" + "a".repeat(64));

function setup(
  blocks: CheckoutBlock[],
  answer: unknown = { status: "recorded", metafield: "written", followUp },
) {
  const requests: { path: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    requests.push({ path, body: JSON.parse(String(init?.body)) });
    if (path === "/v1/checkout-blocks/render")
      return Response.json({
        tenantId,
        slot,
        contract: "CHECKOUTBLOCKS1",
        failOpen: false,
        blocks,
      });
    if (path === "/v1/surveys/submit") return Response.json(answer);
    return Response.json({ status: "recorded" });
  });
  const client = createCheckoutClient({ apiBaseUrl, fetch, sign });
  return { client, fetch, requests, request };
}
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Checkout blocks", () => {
  it.each([mountCheckout, mountThankYou, mountOrderStatus])(
    "renders a banner and signs the exact POST bytes on %s",
    async (mount) => {
      const deps = setup([callout]);
      expect((await mount(deps)).view).toEqual({ kind: "blocks", blocks: [callout] });
      const path = "/v1/checkout-blocks/render";
      expect(deps.requests).toEqual([{ path, body: request }]);
      const init = deps.fetch.mock.calls[0]?.[1];
      expect(init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Archway-Tenant-Id")).toBe(tenantId);
      expect(headers.get("X-Archway-Signature")).toBe("v1=" + "a".repeat(64));
      expect(sign).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId,
          path,
          payload: headers.get("X-Archway-Timestamp") + "." + JSON.stringify(request),
        }),
      );
    },
  );

  it("leaves control exposure to render and emits no further event", async () => {
    const deps = setup([
      {
        type: "control_holdout",
        blockKey: "holdout",
        experiment: { experimentId: "test", variantKey: "control", sourceApp: "archway-convert" },
      },
    ]);
    expect((await mountCheckout(deps)).view).toEqual({ kind: "empty" });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });
  it("adds only a listed offer once and beacons after Shopify accepts", async () => {
    const deps = setup([upsell, callout]);
    const applyCartLinesChange = vi.fn(async () => ({ type: "success" }) as const);
    const controller = await mountCheckout({ ...deps, applyCartLinesChange });
    await controller.accept("addon", "unknown");
    expect(applyCartLinesChange).not.toHaveBeenCalled();
    await Promise.all([controller.accept("addon", "bag"), controller.accept("addon", "bag")]);
    expect(applyCartLinesChange).toHaveBeenCalledExactlyOnceWith({
      type: "addCartLine",
      merchandiseId: "bag",
      quantity: 1,
      attributes: [{ key: "size", value: "small" }],
    });
    expect(deps.requests[1]).toEqual({
      path: "/v1/checkout-blocks/event",
      body: {
        tenantId,
        slot,
        surface: "checkout",
        cartToken: "basket",
        blockKey: "addon",
        variantId: "bag",
        event: "accept",
      },
    });
    expect(controller.view).toEqual({ kind: "blocks", blocks: [callout] });
  });
  it("preserves unrelated line attributes during a variant upgrade", async () => {
    const deps = setup([
      {
        ...upsell,
        offers: [
          {
            variantId: "large",
            upgradeFromVariantId: "small",
            customAttributes: [{ key: "size", value: "large" }],
          },
        ],
      },
    ]);
    const applyCartLinesChange = vi.fn(async () => ({ type: "success" }) as const);
    const attributes = [
      { key: "wrap", value: "yes" },
      { key: "size", value: "small" },
    ];
    const cartLines = [
      {
        lineId: "line",
        variantId: "small",
        productId: "bag",
        quantity: 2,
        unitPriceCents: 100,
        attributes,
      },
    ];
    const controller = await mountCheckout({
      ...deps,
      request: { ...request, cartLines },
      applyCartLinesChange,
    });
    await controller.accept("addon", "large");
    expect(applyCartLinesChange).toHaveBeenCalledExactlyOnceWith({
      type: "updateCartLine",
      id: "line",
      merchandiseId: "large",
      attributes: [
        { key: "wrap", value: "yes" },
        { key: "size", value: "large" },
      ],
    });
  });
  it("does not count an unsuccessful cart mutation", async () => {
    const deps = setup([upsell]);
    const controller = await mountCheckout({
      ...deps,
      applyCartLinesChange: async () => ({ type: "error" }),
    });
    await controller.accept("addon", "bag");
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(controller.view.kind).toBe("empty");
  });
});

describe("Upsell hardening", () => {
  const offer = (variantId: string, extra: Record<string, unknown> = {}) => ({
    variantId,
    customAttributes: [],
    ...extra,
  });
  const apply = () => vi.fn(async () => ({ type: "success" }) as const);

  it("drops offers that require configuration and keeps the block's direct-add offers", () => {
    const parsed = parseCheckoutBlock({
      ...upsell,
      offers: [
        offer("engraved", { attributeBinding: { mode: "requires_configuration" } }),
        offer("bag", { attributeBinding: { mode: "static" } }),
        offer("plain"),
      ],
    });
    expect(parsed).toMatchObject({
      type: "upsell_offer",
      offers: [{ variantId: "bag" }, { variantId: "plain" }],
    });
    expect(parsed && "offers" in parsed && parsed.offers[0]).not.toHaveProperty("attributeBinding");
    // A malformed sibling still rejects the whole block.
    expect(parseCheckoutBlock({ ...upsell, offers: [offer("bag"), { variantId: 7 }] })).toBe(
      undefined,
    );
    // Too many offers rejects before filtering.
    expect(
      parseCheckoutBlock({
        ...upsell,
        offers: Array.from({ length: 11 }, (_, i) =>
          offer(`v${i}`, i ? {} : { attributeBinding: { mode: "requires_configuration" } }),
        ),
      }),
    ).toBe(undefined);
  });

  it("renders no upsell when every offer requires configuration", async () => {
    const deps = setup([
      {
        ...upsell,
        offers: [
          offer("engraved", { attributeBinding: { mode: "requires_configuration" } }),
        ] as never,
      },
    ]);
    expect((await mountCheckout({ ...deps, applyCartLinesChange: apply() })).view).toEqual({
      kind: "empty",
    });
  });

  it("hides upsells when Shopify cannot mutate cart lines", async () => {
    const deps = setup([upsell, callout]);
    expect((await mountThankYou(deps)).view).toEqual({ kind: "blocks", blocks: [callout] });
    const blocked = await mountCheckout({
      ...setup([upsell]),
      applyCartLinesChange: apply(),
      canAddCartLine: () => false,
    });
    expect(blocked.view).toEqual({ kind: "empty" });
  });

  it("filters add and upgrade offers by what Shopify allows", async () => {
    const mixed = {
      ...upsell,
      offers: [offer("bag"), offer("large", { upgradeFromVariantId: "small" })],
    } as CheckoutBlock;
    const variants = async (allow: {
      canAddCartLine?: () => boolean;
      canUpdateCartLine?: () => boolean;
    }) => {
      const view = (
        await mountCheckout({ ...setup([mixed]), applyCartLinesChange: apply(), ...allow })
      ).view;
      return view.kind === "blocks" && view.blocks[0]?.type === "upsell_offer"
        ? view.blocks[0].offers.map((o) => o.variantId)
        : [];
    };
    expect(await variants({})).toEqual(["bag", "large"]);
    expect(await variants({ canAddCartLine: () => false })).toEqual(["large"]);
    expect(await variants({ canUpdateCartLine: () => false })).toEqual(["bag"]);
    expect(await variants({ canAddCartLine: () => false, canUpdateCartLine: () => false })).toEqual(
      [],
    );
  });

  it("upgrades the live cart line with its current attributes, not the mount-time snapshot", async () => {
    const deps = setup([
      {
        ...upsell,
        offers: [
          offer("large", {
            upgradeFromVariantId: "small",
            customAttributes: [{ key: "size", value: "large" }],
          }),
        ],
      } as CheckoutBlock,
    ]);
    const line = { variantId: "small", productId: "bag", quantity: 1, unitPriceCents: 100 };
    const stale = [{ ...line, lineId: "stale", attributes: [{ key: "size", value: "small" }] }];
    const live = [
      {
        ...line,
        lineId: "live",
        attributes: [
          { key: "size", value: "small" },
          { key: "engraving", value: "Ada" },
        ],
      },
    ];
    const applyCartLinesChange = apply();
    const controller = await mountCheckout({
      ...deps,
      request: { ...request, cartLines: stale },
      applyCartLinesChange,
      readCartLines: () => live,
    });
    await controller.accept("addon", "large");
    expect(applyCartLinesChange).toHaveBeenCalledExactlyOnceWith({
      type: "updateCartLine",
      id: "live",
      merchandiseId: "large",
      attributes: [
        { key: "size", value: "large" },
        { key: "engraving", value: "Ada" },
      ],
    });
  });

  it("falls back to request lines when live lines are unavailable and skips a removed source line", async () => {
    const upgrade = {
      ...upsell,
      offers: [offer("large", { upgradeFromVariantId: "small" })],
    } as CheckoutBlock;
    const cartLines = [
      { lineId: "line", variantId: "small", productId: "bag", quantity: 1, unitPriceCents: 100 },
    ];
    const fallback = apply();
    const a = await mountCheckout({
      ...setup([upgrade]),
      request: { ...request, cartLines },
      applyCartLinesChange: fallback,
      readCartLines: () => undefined,
    });
    await a.accept("addon", "large");
    expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ id: "line" }));
    const removed = apply();
    const b = await mountCheckout({
      ...setup([upgrade]),
      request: { ...request, cartLines },
      applyCartLinesChange: removed,
      readCartLines: () => [],
    });
    await b.accept("addon", "large");
    expect(removed).not.toHaveBeenCalled();
  });
});

describe("Survey lifecycle", () => {
  it("deduplicates impressions across remounts for one order and question", async () => {
    const deps = setup([survey]);
    await Promise.all([mountThankYou(deps), mountThankYou(deps)]);
    await mountOrderStatus({ ...deps, request: { ...request, orderId: "99" } });
    expect(
      deps.requests.filter((r) => r.path === "/v1/surveys/impression").map((r) => r.body),
    ).toEqual([
      { ...key, slot, surface: "thank_you" },
      { ...key, slot, surface: "order_status", orderId: "99" },
    ]);
  });
  it("treats an OrderIdentity GID and its Order GID as one order", async () => {
    const identity = "gid://shopify/OrderIdentity/12";
    const deps = setup([survey], {
      status: "recorded",
      metafield: "written",
      orderId,
      incentive: { couponCode: "THANKS" },
    });
    const controller = await mountThankYou({ ...deps, request: { ...request, orderId: identity } });
    await mountOrderStatus(deps);
    expect(deps.requests.filter((r) => r.path === "/v1/surveys/impression")).toHaveLength(1);
    await controller.submit("question", { selectedOptionKey: "friend" });
    expect(controller.view).toEqual({
      kind: "blocks",
      blocks: [
        { type: "incentive", blockKey: "question", surveyKey, incentive: { couponCode: "THANKS" } },
      ],
    });
  });
  it("keeps malformed Shopify order GIDs distinct from the canonical order", async () => {
    for (const suffix of ["012", "12?foo=1", "12\n", "1".repeat(21)]) {
      const deps = setup([survey]);
      await mountThankYou({
        ...deps,
        request: { ...request, orderId: `gid://shopify/OrderIdentity/${suffix}` },
      });
      await mountThankYou({
        ...deps,
        request: { ...request, orderId: `gid://shopify/Order/${suffix}` },
      });
      await mountOrderStatus(deps);
      expect(
        deps.requests.filter((r) => r.path === "/v1/surveys/impression"),
        JSON.stringify(suffix),
      ).toHaveLength(3);
    }
  });
  it("keys plain numeric ids with their Shopify order and non-Shopify GIDs as given", async () => {
    const deps = setup([survey]);
    await mountThankYou({ ...deps, request: { ...request, orderId: "12" } });
    await mountThankYou({ ...deps, request: { ...request, orderId: "gid://archway/Order/12" } });
    await mountOrderStatus(deps);
    await mountOrderStatus({
      ...deps,
      request: { ...request, orderId: "gid://shopify/OrderIdentity/12" },
    });
    expect(
      deps.requests
        .filter((r) => r.path === "/v1/surveys/impression")
        .map((r) => (r.body as { orderId?: unknown }).orderId),
    ).toEqual(["12", "gid://archway/Order/12"]);
  });
  it("never requests impressions without an order", async () => {
    const { orderId: _, ...cart } = request;
    const deps = setup([survey]);
    expect((await mountThankYou({ ...deps, request: cart })).view.kind).toBe("empty");
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });
  it("records step one once, then records option and text separately from step one", async () => {
    const deps = setup([survey]);
    const controller = await mountThankYou(deps);
    const answer = { selectedOptionKey: "social" };
    await Promise.all([
      controller.submit("question", answer),
      controller.submit("question", answer),
    ]);
    expect(controller.view).toEqual({
      kind: "blocks",
      blocks: [{ type: "clarification", blockKey: "question", surveyKey, followUp }],
    });
    const detail = { selectedOptionKey: "video", freeText: "New releases" };
    await controller.clarify("question", detail);
    expect(deps.requests.slice(2)).toEqual([
      { path: "/v1/surveys/submit", body: { ...key, ...answer } },
      { path: "/v1/surveys/clarify", body: { ...key, ...detail } },
    ]);
    expect(controller.view.kind).toBe("empty");
  });
  it("keeps the first answer when the follow-up is dismissed", async () => {
    const deps = setup([survey]);
    const controller = await mountOrderStatus(deps);
    await controller.submit("question", { selectedOptionKey: "social" });
    controller.close("question");
    await controller.clarify("question", { freeText: "late" });
    expect(deps.requests.slice(2)).toEqual([
      { path: "/v1/surveys/submit", body: { ...key, selectedOptionKey: "social" } },
    ]);
    expect(controller.view.kind).toBe("empty");
  });
  it("finishes immediately without a follow-up", async () => {
    const controller = await mountThankYou(
      setup([survey], { status: "recorded", orderId, surveyKey, metafield: "pending" }),
    );
    await controller.submit("question", { selectedOptionKey: "friend" });
    expect(controller.view.kind).toBe("empty");
  });
  it("reveals safe post-submission incentives directly or after follow-up, and rejects malformed rewards", async () => {
    const incentive = { couponCode: "THANKS15", label: "15% off your next order", autoApply: true };
    const direct = await mountThankYou(
      setup([survey], { status: "recorded", metafield: "written", incentive }),
    );
    await direct.submit("question", { selectedOptionKey: "friend" });
    expect(direct.view).toEqual({
      kind: "blocks",
      blocks: [{ type: "incentive", blockKey: "question", surveyKey, incentive }],
    });
    direct.close("question");
    expect(direct.view.kind).toBe("empty");

    const chained = await mountThankYou(
      setup([survey], { status: "recorded", metafield: "written", followUp, incentive }),
    );
    await chained.submit("question", { selectedOptionKeys: ["social", "friend"] });
    expect(chained.view).toEqual({
      kind: "blocks",
      blocks: [{ type: "clarification", blockKey: "question", surveyKey, followUp }],
    });
    await chained.clarify("question", { selectedOptionKey: "video" });
    expect(chained.view).toEqual({
      kind: "blocks",
      blocks: [{ type: "incentive", blockKey: "question", surveyKey, incentive }],
    });

    for (const badIncentive of [
      { couponCode: "<b>XSS</b>", label: "Bad" },
      { couponCode: "   " },
      { couponCode: "VALID", extra: true },
      { couponCode: "VALID", autoApply: "yes" },
    ]) {
      const guarded = await mountThankYou(
        setup([survey], { status: "recorded", metafield: "written", incentive: badIncentive }),
      );
      await guarded.submit("question", { npsScore: 9 });
      expect(guarded.view.kind).toBe("empty");
    }
  });
});

describe("Fail-open behavior", () => {
  it.each([
    { failOpen: true },
    { tenantId: "different" },
    { slot: "different" },
    { contract: "unknown" },
  ])("drops unusable render responses %o", async (patch) => {
    const deps = setup([survey]);
    deps.fetch.mockResolvedValueOnce(
      Response.json({
        tenantId,
        slot,
        contract: "CHECKOUTBLOCKS1",
        failOpen: false,
        blocks: [survey],
        ...patch,
      }),
    );
    expect((await mountThankYou(deps)).view.kind).toBe("empty");
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });
  it("aborts after 800ms even when fetch ignores the signal", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
    const pending = mountCheckout({
      request,
      client: createCheckoutClient({ apiBaseUrl, sign, fetch }),
    });
    await vi.advanceTimersByTimeAsync(799);
    const signal = fetch.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect((await pending).view.kind).toBe("empty");
  });
  it("includes a stalled signing operation in the same 800ms", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const pending = mountCheckout({
      request,
      client: createCheckoutClient({ apiBaseUrl, sign: () => new Promise(() => {}), fetch }),
    });
    await vi.advanceTimersByTimeAsync(800);
    expect((await pending).view.kind).toBe("empty");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("drops failed impression beacons and contains submission failures", async () => {
    const deps = setup([survey]);
    const controller = await mountOrderStatus({
      ...deps,
      client: {
        ...deps.client,
        recordSurveyImpression: async () => {
          throw new Error("offline");
        },
      },
    });
    deps.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await controller.submit("question", { selectedOptionKey: "friend" });
    expect(controller.view.kind).toBe("empty");
  });
});

describe("server block validation", () => {
  it.each([
    ["an unknown type", { ...callout, type: "html" }],
    ["a missing blockKey", { ...callout, blockKey: undefined }],
    ["a path blockKey", { ...callout, blockKey: "../x" }],
    ["an inherited tone", { ...callout, tone: "constructor" }],
    ["a control character in a title", { ...callout, title: "Ship\u0000ping" }],
    ["a bidi override in a body", { ...callout, body: "Free \u202edelivery" }],
    ["a line separator in a body", { ...callout, body: "Free\u2028delivery" }],
    ["an oversized body", { ...callout, body: "x".repeat(1001) }],
    ["a blank heading", { ...upsell, heading: " " }],
    ["non-array offers", { ...upsell, offers: {} }],
    ["too many offers", { ...upsell, offers: Array.from({ length: 11 }, () => upsell.offers[0]) }],
    ["a negative price", { ...upsell, offers: [{ ...upsell.offers[0], priceCents: -1 }] }],
    ["a fractional price", { ...upsell, offers: [{ ...upsell.offers[0], priceCents: 1.5 }] }],
    [
      "an infinite discount",
      { ...upsell, offers: [{ ...upsell.offers[0], discountPercent: Infinity }] },
    ],
    ["a lowercase currency", { ...upsell, offers: [{ ...upsell.offers[0], currencyCode: "usd" }] }],
    [
      "a control character in an attribute",
      { ...upsell, offers: [{ variantId: "bag", customAttributes: [{ key: "k", value: "\n" }] }] },
    ],
    ["a non-boolean allowOther", { ...survey, allowOther: "yes" }],
    ["an unknown question type", { ...survey, questionType: "essay" }],
    ["a zero maxSelections", { ...survey, maxSelections: 0 }],
    ["an option with a bad key", { ...survey, options: [{ key: "a b", label: "A" }] }],
    [
      "too many options",
      { ...survey, options: Array.from({ length: 33 }, (_, i) => ({ key: "o" + i, label: "O" })) },
    ],
  ])("drops a block with %s", async (_label, block) => {
    expect(parseCheckoutBlock(block)).toBeUndefined();
    const deps = setup([block as CheckoutBlock, callout]);
    expect((await mountCheckout(deps)).view).toEqual({ kind: "blocks", blocks: [callout] });
  });

  it("strips unknown fields from accepted blocks", () => {
    expect(parseCheckoutBlock({ ...callout, onclick: "x", __proto__: { evil: 1 } })).toEqual(
      callout,
    );
    expect(
      parseCheckoutBlock({ ...upsell, offers: [{ ...upsell.offers[0], href: "javascript:x" }] }),
    ).toEqual(upsell);
  });

  describe("accepts every producer-valid block at its maximum length", () => {
    // Astral emoji are two UTF-16 code units but one code point, as the producer schemas count them.
    const astral = (length: number) => "🛍".repeat(length);
    const mixed = (length: number) => "é😀".repeat(length / 2);
    const attributes = (count: number, keyLength = 128, valueLength = 512) =>
      Array.from({ length: count }, (_, i) => ({
        key: String(i).padStart(3, "0") + "k".repeat(keyLength - 3),
        value: astral(valueLength),
      }));
    const maxUpsell = {
      ...upsell,
      heading: astral(200),
      ctaLabel: mixed(200),
      offers: [
        {
          variantId: "gid://shopify/ProductVariant/1",
          productId: "gid://shopify/Product/1",
          title: "T".repeat(255) + " - " + Array(3).fill("V".repeat(255)).join(" / "),
          priceCents: 1200,
          currencyCode: "USD",
          badge: astral(200),
          customAttributes: attributes(64),
        },
      ],
    };
    const maxBanner = {
      ...callout,
      title: astral(100),
      body: mixed(280),
    };
    const maxSurvey = {
      ...survey,
      prompt: astral(200),
      questionType: "multi_response",
      maxSelections: 20,
      options: Array.from({ length: 20 }, (_, i) => ({ key: "o" + i, label: astral(80) })),
      otherLabel: astral(60),
    };

    it.each([
      ["upsell", maxUpsell],
      ["banner", maxBanner],
      ["survey", maxSurvey],
    ])("keeps a maximal %s block", (_label, block) => {
      expect(parseCheckoutBlock(block)).toEqual(block);
    });

    const offer = maxUpsell.offers[0]!;
    it.each([
      ["a 201 code point heading", { ...maxUpsell, heading: astral(201) }],
      ["a 201 code point CTA", { ...maxUpsell, ctaLabel: astral(201) }],
      ["65 attributes", { ...maxUpsell, offers: [{ ...offer, customAttributes: attributes(65) }] }],
      [
        "a 129 code point attribute key",
        { ...maxUpsell, offers: [{ ...offer, customAttributes: attributes(1, 129) }] },
      ],
      [
        "a 513 code point attribute value",
        { ...maxUpsell, offers: [{ ...offer, customAttributes: attributes(1, 128, 513) }] },
      ],
    ])("drops an upsell with %s", (_label, block) => {
      expect(parseCheckoutBlock(block)).toBeUndefined();
    });
  });

  it("renders nothing when blocks is not an array and caps the block count", async () => {
    expect((await mountCheckout(setup({} as never))).view).toEqual({ kind: "empty" });
    const many = Array.from({ length: 20 }, (_, i) => ({ ...callout, blockKey: "b" + i }));
    const view = (await mountCheckout(setup(many))).view;
    expect(view.kind === "blocks" && view.blocks.length).toBe(16);
  });

  it.each([
    { ...followUp, prompt: "\u0007" },
    { ...followUp, parentOptionKey: "" },
    { ...followUp, allowFreeText: 1 },
    { ...followUp, options: [{ key: "video" }] },
    "string",
  ])("ignores a malformed follow-up %#", async (bad) => {
    expect(parseFollowUp(bad)).toBeUndefined();
    const deps = setup([survey], { status: "recorded", metafield: "written", followUp: bad });
    const controller = await mountThankYou(deps);
    await controller.submit("question", { selectedOptionKey: "social" });
    expect(controller.view.kind === "blocks" && controller.view.blocks[0]?.type).not.toBe(
      "clarification",
    );
  });
});
