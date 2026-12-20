/// <reference lib="es2024.promise" />
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createPostPurchaseClient,
  createPostPurchaseController,
  handleShouldRender,
  MAX_NETWORK_TIMEOUT_MS,
  type ShowOffer,
  type PostPurchaseClient,
} from "../src/index.ts";

const purchase = {
  tenantId: "12345678-1234-4123-8123-123456789abc",
  orderId: "42",
  funnelKey: "extras",
  referenceId: "ref",
};
const context = { cart: { currencyCode: "USD", subtotalCents: 2000, lines: [] } };
const inputData = {
  tenantId: purchase.tenantId,
  orderId: "42",
  funnelKey: "extras",
  initialPurchase: { referenceId: "ref" },
  token: "shopify-input",
  context,
};
const offer = {
  stepKey: "first",
  variantId: "gid://shopify/ProductVariant/10",
  discountPercent: 15,
  unitPriceCents: 1234,
  currencyCode: "USD",
  expiresAt: 30500,
  offerToken: "a".repeat(64),
};
const first: ShowOffer = {
  decision: "show",
  heading: "Add an extra",
  body: "",
  acceptLabel: "Add",
  declineLabel: "Skip",
  timerSeconds: 31,
  offer,
};
const second: ShowOffer = {
  ...first,
  offer: { ...offer, stepKey: "smaller", variantId: "12", discountPercent: 0, expiresAt: 50000 },
};
const initialData = { ...first, depth: 1 } as const;
const calculatedPurchase = {
  addedTaxLines: [{ title: "Tax" }],
  addedShippingLines: [{ presentmentTitle: "Delivery" }],
  totalOutstandingSet: { presentmentMoney: { amount: "14.33", currencyCode: "USD" } },
};

function setup() {
  return {
    initialData,
    inputData,
    branches: {
      first: { declineNextStepKey: "smaller", acceptNextStepKey: "bundle" },
      smaller: { acceptNextStepKey: "third", declineNextStepKey: "third" },
    },
    client: {
      offer: vi.fn<PostPurchaseClient["offer"]>().mockResolvedValue(second),
      signChangeset: vi
        .fn<PostPurchaseClient["signChangeset"]>()
        .mockResolvedValue({ token: "signed" }),
    },
    calculateChangeset: vi.fn(async () => ({ status: "processed", calculatedPurchase }) as const),
    applyChangeset: vi.fn(
      async () => ({ status: "processed", changesetApplicationsRemaining: 2 }) as const,
    ),
    done: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

it("persists only the display step and signed offer before rendering", async () => {
  const update = vi.fn(async () => {});
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(first));
  const client = createPostPurchaseClient(
    "https://example.test",
    async () => ({ "X-Archway-Signature": "signature" }),
    send,
  );
  expect(await handleShouldRender(inputData, { update }, client)).toEqual({ render: true });
  expect(update).toHaveBeenCalledWith(initialData);
  const [url, init] = send.mock.calls[0]!;
  expect(String(url)).toBe("https://example.test/v1/post-purchase/offer");
  expect(init?.method).toBe("POST");
  expect(new Headers(init?.headers).get("X-Archway-Signature")).toBe("signature");
  expect(JSON.parse(String(init?.body))).toEqual({ ...purchase, context });
});

it("skips complete, expired and failed offers and failed storage", async () => {
  const update = vi.fn().mockRejectedValue(new Error("Unavailable"));
  const { client } = setup();
  client.offer
    .mockResolvedValueOnce({ decision: "complete", redirectTo: "/orders/thanks" })
    .mockResolvedValueOnce({ ...first, offer: { ...offer, expiresAt: 0 } })
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(first);
  for (let i = 0; i < 4; i++)
    expect(await handleShouldRender(inputData, { update }, client)).toEqual({ render: false });
  expect(update).toHaveBeenCalledTimes(1);
});

it("aborts at 800 ms even if fetch ignores cancellation, without writing late data", async () => {
  const update = vi.fn();
  const response = Promise.withResolvers<Response>();
  const send = vi.fn<typeof fetch>().mockReturnValue(response.promise);
  const client = createPostPurchaseClient("https://example.test", async () => ({}), send);
  const pending = handleShouldRender(inputData, { update }, client);
  await vi.advanceTimersByTimeAsync(799);
  const signal = send.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(await pending).toEqual({ render: false });
  response.resolve(Response.json(first));
  await vi.advanceTimersByTimeAsync(1);
  expect(update).not.toHaveBeenCalled();
});

it("previews live amounts, signs unchanged terms once, then follows the accepted branch", async () => {
  const deps = setup();
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ token: "signed" }))
    .mockResolvedValueOnce(Response.json({ decision: "complete", redirectTo: "/orders/thanks" }));
  const client = createPostPurchaseClient("https://example.test", async () => ({}), send);
  const controller = createPostPurchaseController({ ...deps, client });
  await controller.ready;
  expect(deps.calculateChangeset).toHaveBeenCalledWith({
    changes: [
      {
        type: "add_variant",
        variantId: 10,
        quantity: 1,
        discount: { value: 15, valueType: "percentage", title: first.heading },
      },
    ],
  });
  expect(controller.state).toEqual({ kind: "ready", step: initialData, calculatedPurchase });
  await Promise.all([controller.accept(), controller.accept(), controller.decline()]);
  expect(send).toHaveBeenCalledTimes(2);
  const [url, init] = send.mock.calls[0]!;
  expect(String(url)).toBe("https://example.test/v1/post-purchase/sign-changeset");
  expect(JSON.parse(String(init?.body))).toEqual({
    ...purchase,
    shopifyToken: inputData.token,
    offer,
  });
  expect(deps.applyChangeset).toHaveBeenCalledExactlyOnceWith("signed");
  expect(JSON.parse(String(send.mock.calls[1]![1]?.body))).toEqual({
    ...purchase,
    context,
    stepKey: "bundle",
    stepHistory: ["first"],
    acceptedVariantIds: [offer.variantId],
  });
  expect(deps.done).toHaveBeenCalledOnce();
});

it.each(["accept", "decline"] as const)(
  "previews a downsell and stops at depth two on %s",
  async (action) => {
    const deps = setup();
    const controller = createPostPurchaseController(deps);
    await controller.ready;
    await controller.decline();
    expect(deps.client.signChangeset).not.toHaveBeenCalled();
    expect(deps.client.offer.mock.calls[0]?.[0]).toEqual({
      ...purchase,
      context,
      stepKey: "smaller",
      stepHistory: ["first"],
      acceptedVariantIds: [],
    });
    expect(deps.calculateChangeset).toHaveBeenLastCalledWith({
      changes: [{ type: "add_variant", variantId: 12, quantity: 1 }],
    });
    expect(controller.state).toMatchObject({
      kind: "ready",
      step: { depth: 2, offer: second.offer },
    });
    await vi.advanceTimersByTimeAsync(31000);
    expect(controller.secondsRemaining).toBe(19);
    await controller[action]();
    expect(deps.client.offer).toHaveBeenCalledTimes(1);
    expect(deps.applyChangeset).toHaveBeenCalledTimes(action === "accept" ? 1 : 0);
    expect(deps.done).toHaveBeenCalledOnce();
  },
);

it("uses the absolute deadline even while a signing response is in flight", async () => {
  const deps = setup();
  const signing = Promise.withResolvers<{ token: string }>();
  deps.client.signChangeset.mockReturnValue(signing.promise);
  const controller = createPostPurchaseController(deps);
  await controller.ready;
  await vi.advanceTimersByTimeAsync(30499);
  expect(controller.secondsRemaining).toBe(1);
  const pending = controller.accept();
  await vi.advanceTimersByTimeAsync(1);
  expect(controller.secondsRemaining).toBe(0);
  expect(deps.done).toHaveBeenCalledOnce();
  signing.resolve({ token: "late" });
  await pending;
  await controller.accept();
  expect(deps.applyChangeset).not.toHaveBeenCalled();
  expect(deps.done).toHaveBeenCalledOnce();
});

it("never accepts an expired step or failed preview", async () => {
  for (const expired of [true, false]) {
    const deps = setup();
    vi.setSystemTime(expired ? 30500 : 0);
    deps.calculateChangeset.mockRejectedValue(new Error("Unavailable"));
    const controller = createPostPurchaseController(deps);
    await controller.ready;
    await controller.accept();
    expect(deps.calculateChangeset).toHaveBeenCalledTimes(expired ? 0 : 1);
    expect(deps.client.signChangeset).not.toHaveBeenCalled();
    expect(deps.done).toHaveBeenCalledOnce();
  }
});

it("ends without another offer if payment was not processed", async () => {
  const deps = setup();
  const controller = createPostPurchaseController({
    ...deps,
    applyChangeset: async () => ({ status: "unprocessed", changesetApplicationsRemaining: 2 }),
  });
  await controller.ready;
  await controller.accept();
  expect(deps.client.offer).not.toHaveBeenCalled();
  expect(deps.done).toHaveBeenCalledOnce();
});

it("abandons signing after the network deadline without applying a late token", async () => {
  const deps = setup();
  const signing = Promise.withResolvers<{ token: string }>();
  deps.client.signChangeset.mockReturnValue(signing.promise);
  const controller = createPostPurchaseController(deps);
  await controller.ready;
  const pending = controller.accept();
  await vi.advanceTimersByTimeAsync(800);
  await pending;
  signing.resolve({ token: "late" });
  await vi.advanceTimersByTimeAsync(1);
  expect(deps.applyChangeset).not.toHaveBeenCalled();
  expect(deps.done).toHaveBeenCalledOnce();
});

it.each([
  "http://example.test",
  "https://127.0.0.1",
  "https://localhost",
  "https://[::ffff:a9fe:a9fe]",
  "https://metadata.google.internal",
])("skips the unsafe endpoint %s before signing or transmitting purchase data", async (origin) => {
  const send = vi.fn<typeof fetch>();
  const authenticate = vi.fn(async () => ({}));
  const client = createPostPurchaseClient(origin, authenticate, send);
  expect(await handleShouldRender(inputData, { update: vi.fn() }, client)).toEqual({
    render: false,
  });
  expect(authenticate).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("keeps a far-future offer open instead of overflowing the 32-bit setTimeout delay", async () => {
  const deps = setup();
  const expiresAt = MAX_NETWORK_TIMEOUT_MS + 60_000;
  const controller = createPostPurchaseController({
    ...deps,
    initialData: { ...initialData, offer: { ...offer, expiresAt } },
  });
  await controller.ready;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controller.state.kind).toBe("ready");
  expect(deps.done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(MAX_NETWORK_TIMEOUT_MS - 60_000);
  expect(deps.done).toHaveBeenCalledOnce();
});

it.each([
  ["a step key with spaces", { offer: { ...offer, stepKey: "first step" } }],
  ["an uppercase step key", { offer: { ...offer, stepKey: "First" } }],
  ["a path step key", { offer: { ...offer, stepKey: "../first" } }],
  ["an empty step key", { offer: { ...offer, stepKey: "" } }],
  ["a 129-character step key", { offer: { ...offer, stepKey: "a".repeat(129) } }],
  ["a non-string step key", { offer: { ...offer, stepKey: 7 } }],
  ["a heading with NUL", { heading: "Add\u0000 an extra" }],
  ["a heading with a bidi override", { heading: "Add ‮artxe na" }],
  ["a heading with a line separator", { heading: "Add an extra" }],
  ["a heading with a newline", { heading: "Add\nan extra" }],
  ["a 141-character heading", { heading: "a".repeat(141) }],
])("never shows or previews an offer with %s", async (_label, patch) => {
  const bad = { ...first, ...patch } as ShowOffer;
  const update = vi.fn(async () => {});
  const { client } = setup();
  client.offer.mockResolvedValueOnce(bad);
  expect(await handleShouldRender(inputData, { update }, client)).toEqual({ render: false });
  expect(update).not.toHaveBeenCalled();

  const deps = setup();
  const controller = createPostPurchaseController({ ...deps, initialData: { ...bad, depth: 1 } });
  await controller.ready;
  expect(deps.calculateChangeset).not.toHaveBeenCalled();
  expect(deps.done).toHaveBeenCalledOnce();
});

it("shows an offer whose step key and heading sit exactly at their limits", async () => {
  const update = vi.fn(async () => {});
  const { client } = setup();
  const edge = {
    ...first,
    heading: "a".repeat(140),
    offer: { ...offer, stepKey: "a".repeat(128) },
  };
  client.offer.mockResolvedValueOnce(edge);
  expect(await handleShouldRender(inputData, { update }, client)).toEqual({ render: true });
});

it("honors an explicit timeoutMs for ShouldRender and controller requests", async () => {
  const update = vi.fn();
  const response = Promise.withResolvers<Response>();
  const send = vi.fn<typeof fetch>().mockReturnValue(response.promise);
  const client = createPostPurchaseClient("https://example.test", async () => ({}), send);
  const pending = handleShouldRender(inputData, { update }, client, { timeoutMs: 2000 });
  await vi.advanceTimersByTimeAsync(1999);
  const signal = send.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(await pending).toEqual({ render: false });
  response.resolve(Response.json(first));
  await vi.advanceTimersByTimeAsync(1);
  expect(update).not.toHaveBeenCalled();

  const deps = setup();
  const signing = Promise.withResolvers<{ token: string }>();
  deps.client.signChangeset.mockReturnValue(signing.promise);
  const controller = createPostPurchaseController({ ...deps, timeoutMs: 1500 });
  await controller.ready;
  const accepting = controller.accept();
  await vi.advanceTimersByTimeAsync(1499);
  expect(deps.done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await accepting;
  signing.resolve({ token: "late" });
  await vi.advanceTimersByTimeAsync(1);
  expect(deps.applyChangeset).not.toHaveBeenCalled();
  expect(deps.done).toHaveBeenCalledOnce();
});

it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
  "falls back to 800 ms for an invalid timeoutMs (%s)",
  async (timeoutMs) => {
    const response = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>().mockReturnValue(response.promise);
    const client = createPostPurchaseClient("https://example.test", async () => ({}), send);
    const pending = handleShouldRender(inputData, { update: vi.fn() }, client, { timeoutMs });
    await vi.advanceTimersByTimeAsync(799);
    const signal = send.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toEqual({ render: false });
  },
);

it("accepts the signed 32-bit setTimeout maximum as timeoutMs", async () => {
  expect(MAX_NETWORK_TIMEOUT_MS).toBe(2_147_483_647);
  const response = Promise.withResolvers<Response>();
  const send = vi.fn<typeof fetch>().mockReturnValue(response.promise);
  const client = createPostPurchaseClient("https://example.test", async () => ({}), send);
  const pending = handleShouldRender(inputData, { update: vi.fn() }, client, {
    timeoutMs: MAX_NETWORK_TIMEOUT_MS,
  });
  await vi.advanceTimersByTimeAsync(800);
  const signal = send.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  response.resolve(Response.json({ decision: "complete", redirectTo: "/orders/thanks" }));
  expect(await pending).toEqual({ render: false });
  expect(signal?.aborted).toBe(false);
});

it.each([2_147_483_648, Number.MAX_SAFE_INTEGER])(
  "falls back to 800 ms for a timeoutMs above the setTimeout maximum (%s)",
  async (timeoutMs) => {
    const response = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>().mockReturnValue(response.promise);
    const client = createPostPurchaseClient("https://example.test", async () => ({}), send);
    const pending = handleShouldRender(inputData, { update: vi.fn() }, client, { timeoutMs });
    await vi.advanceTimersByTimeAsync(1);
    const signal = send.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(798);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toEqual({ render: false });
  },
);

it.each(["accept", "decline"] as const)(
  "abandons a stalled follow-up offer after %s at timeoutMs without previewing it",
  async (action) => {
    const deps = setup();
    const followUp = Promise.withResolvers<ShowOffer>();
    deps.client.offer.mockReturnValue(followUp.promise);
    const controller = createPostPurchaseController({ ...deps, timeoutMs: 1500 });
    await controller.ready;
    expect(deps.calculateChangeset).toHaveBeenCalledOnce();
    const pending = controller[action]();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.client.offer).toHaveBeenCalledOnce();
    const signal = deps.client.offer.mock.calls[0]?.[1];
    await vi.advanceTimersByTimeAsync(1499);
    expect(signal?.aborted).toBe(false);
    expect(deps.done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(signal?.aborted).toBe(true);
    expect(deps.done).toHaveBeenCalledOnce();
    expect(controller.state).toEqual({ kind: "done" });
    followUp.resolve(second);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.calculateChangeset).toHaveBeenCalledOnce();
    expect(controller.state).toEqual({ kind: "done" });
    expect(deps.done).toHaveBeenCalledOnce();
  },
);
