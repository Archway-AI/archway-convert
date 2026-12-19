import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCheckoutClient,
  mountCheckout,
  mountThankYou,
  mountOrderStatus,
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
