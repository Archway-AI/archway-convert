import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPostPurchaseHandlers,
  createShopifyPostPurchaseClient,
  mapShopifyPostPurchaseInput,
  parseOutstandingCharge,
  parsePostPurchaseConfig,
  registerPostPurchaseExtension,
  SHOPIFY_WORKER_NETWORK_TIMEOUT_MS,
  VALID_ISO_CURRENCIES,
  type RemoteComponent,
  type RemoteRoot,
  type ShowOffer,
  type StoredStep,
} from "../src/index.ts";

const tenantId = "12345678-1234-4123-8123-123456789ABC";
const apiBaseUrl = "https://api.example.com";
const token = "eyJhbGciOiJIUzI1NiJ9.eyJpYXQiOjF9.c2lnbmF0dXJl";

const shopifyInput = (overrides: Record<string, unknown> = {}) => ({
  extensionPoint: "Checkout::PostPurchase::Render",
  token,
  shop: { id: 1, domain: "shop-a.myshopify.com" },
  initialPurchase: {
    referenceId: "ref-1",
    destinationCountryCode: "CA",
    // Includes $5.00 shipping and $4.00 tax on top of the $45.50 of merchandise.
    totalPriceSet: {
      shopMoney: { amount: "54.50", currencyCode: "USD" },
      presentmentMoney: { amount: "73.10", currencyCode: "CAD" },
    },
    lineItems: [
      {
        product: { id: 11, title: "Book", variant: { id: 101, title: "Hardcover" } },
        quantity: 2,
        totalPriceSet: { shopMoney: { amount: "40.00", currencyCode: "USD" } },
      },
      {
        product: { id: "gid://shopify/Product/12", variant: { id: "102" } },
        quantity: 1,
        totalPriceSet: { shopMoney: { amount: "5.50", currencyCode: "USD" } },
      },
    ],
    ...overrides,
  },
});

const line = (overrides: Record<string, unknown> = {}) => ({
  product: { id: 13, variant: { id: 103 } },
  quantity: 1,
  totalPriceSet: { shopMoney: { amount: "9.00", currencyCode: "USD" } },
  ...overrides,
});

const offer = () => ({
  stepKey: "first",
  variantId: "gid://shopify/ProductVariant/10",
  discountPercent: 10,
  unitPriceCents: 2000,
  currencyCode: "USD",
  expiresAt: Date.now() + 60_000,
  offerToken: "a".repeat(64),
});
const showOffer = (): ShowOffer => ({
  decision: "show",
  heading: "One more item",
  body: "Special deal",
  acceptLabel: "Add to order",
  declineLabel: "No thanks",
  timerSeconds: 60,
  offer: offer(),
});

function api(responses: Record<string, unknown>) {
  const calls: { path: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push({
      path,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json(responses[path] ?? {});
  });
  return { fetch, calls };
}

class FakeNode implements RemoteComponent {
  readonly children: (FakeNode | { text: string })[] = [];
  readonly type: string;
  readonly props: Record<string, unknown>;
  constructor(type: string, props: Record<string, unknown>) {
    this.type = type;
    this.props = props;
  }
  appendChild(child: RemoteComponent | object) {
    this.children.push(child as FakeNode);
  }
  find(type: string): FakeNode[] {
    return this.children.flatMap((c) =>
      c instanceof FakeNode ? [...(c.type === type ? [c] : []), ...c.find(type)] : [],
    );
  }
  text(): string {
    return this.children.map((c) => (c instanceof FakeNode ? c.text() : c.text)).join(" ");
  }
}

function fakeRoot() {
  const children: FakeNode[] = [];
  const root: RemoteRoot & { nodes: FakeNode[]; mount: ReturnType<typeof vi.fn<() => void>> } = {
    nodes: children,
    get children() {
      return children;
    },
    createComponent: (type, props = {}) => new FakeNode(type, props),
    createText: (text) => ({ text }),
    appendChild: (child) => {
      children.push(child as FakeNode);
    },
    removeChild: (child) => {
      children.splice(children.indexOf(child as FakeNode), 1);
    },
    mount: vi.fn<() => void>(),
  };
  return root;
}

function registered(config: Parameters<typeof registerPostPurchaseExtension>[1]) {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  registerPostPurchaseExtension((target, handler) => {
    handlers.set(target, handler as never);
  }, config);
  return handlers;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createShopifyPostPurchaseClient", () => {
  it("sends Shopify's input token as the bearer and no signature", async () => {
    const { fetch, calls } = api({ "/v1/post-purchase/offer": showOffer() });
    const client = createShopifyPostPurchaseClient({ apiBaseUrl, token, fetch });
    await client.offer(
      {
        tenantId,
        referenceId: "ref-1",
        context: { cart: { currencyCode: "USD", subtotalCents: 0, lines: [] } },
      },
      new AbortController().signal,
    );
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer " + token);
    expect(calls[0]!.headers.get("x-archway-tenant-id")).toBe(tenantId);
    expect(calls[0]!.headers.get("x-archway-signature")).toBeNull();
  });

  it("refuses a token that could break the header", () => {
    expect(() => createShopifyPostPurchaseClient({ apiBaseUrl, token: "a\r\nb" })).toThrow(/token/);
    expect(() => createShopifyPostPurchaseClient({ apiBaseUrl, token: "" })).toThrow(/token/);
  });
});

describe("mapShopifyPostPurchaseInput", () => {
  it("maps Shopify inputData to Convert InputData in exact minor units", () => {
    expect(
      mapShopifyPostPurchaseInput(shopifyInput(), { tenantId, funnelKey: "recommend" }),
    ).toEqual({
      tenantId: tenantId.toLowerCase(),
      funnelKey: "recommend",
      initialPurchase: { referenceId: "ref-1" },
      token,
      context: {
        countryCode: "CA",
        cart: {
          currencyCode: "USD",
          subtotalCents: 4550,
          lines: [
            {
              lineId: "ref-1:0",
              productId: "gid://shopify/Product/11",
              variantId: "gid://shopify/ProductVariant/101",
              quantity: 2,
              unitPriceCents: 2000,
            },
            {
              lineId: "ref-1:1",
              productId: "gid://shopify/Product/12",
              variantId: "gid://shopify/ProductVariant/102",
              quantity: 1,
              unitPriceCents: 550,
            },
          ],
        },
      },
    });
  });

  it("handles zero-decimal currencies and omits optional fields", () => {
    const mapped = mapShopifyPostPurchaseInput(
      shopifyInput({
        totalPriceSet: undefined,
        lineItems: [
          line({
            quantity: 3,
            totalPriceSet: { shopMoney: { amount: 3000, currencyCode: "JPY" } },
          }),
        ],
        destinationCountryCode: undefined,
      }),
      { tenantId },
    );
    expect(mapped?.context).toEqual({
      cart: {
        currencyCode: "JPY",
        subtotalCents: 3000,
        lines: [
          {
            lineId: "ref-1:0",
            productId: "gid://shopify/Product/13",
            variantId: "gid://shopify/ProductVariant/103",
            quantity: 3,
            unitPriceCents: 1000,
          },
        ],
      },
    });
    expect(mapped).not.toHaveProperty("funnelKey");
  });

  it("sums discounted line totals for the subtotal, never the order total with shipping and tax", () => {
    const mapped = mapShopifyPostPurchaseInput(
      shopifyInput({
        totalPriceSet: { shopMoney: { amount: "54.00", currencyCode: "USD" } },
        lineItems: [
          line({ totalPriceSet: { shopMoney: { amount: "30.00", currencyCode: "USD" } } }),
          line({
            product: { id: 14, variant: { id: 104 } },
            quantity: 3,
            totalPriceSet: { shopMoney: { amount: "15.00", currencyCode: "USD" } },
          }),
        ],
      }),
      { tenantId },
    );
    expect(mapped?.context.cart.subtotalCents).toBe(4500);
    expect(mapped?.context.cart.subtotalCents).not.toBe(5400);
    expect(mapped?.context.cart.lines.map((l) => l.unitPriceCents)).toEqual([3000, 500]);
  });

  it.each([
    ["a non-object", null, {}],
    ["a bad tenant", shopifyInput(), { tenantId: "tenant" }],
    ["a bad funnel key", shopifyInput(), { funnelKey: "bad key!" }],
    ["no token", { ...shopifyInput(), token: undefined }, {}],
    ["a header-breaking token", { ...shopifyInput(), token: "a\nb" }, {}],
    ["no reference", shopifyInput({ referenceId: "" }), {}],
    ["missing lineItems", shopifyInput({ lineItems: undefined }), {}],
    ["null lineItems", shopifyInput({ lineItems: null }), {}],
    ["non-array lineItems", shopifyInput({ lineItems: { 0: line() } }), {}],
    ["empty lineItems", shopifyInput({ lineItems: [] }), {}],
    ["a null line among valid ones", shopifyInput({ lineItems: [line(), null] }), {}],
    [
      "a line without a variant",
      shopifyInput({ lineItems: [line(), line({ product: { id: 14 } })] }),
      {},
    ],
    [
      "a line with a bad product id",
      shopifyInput({ lineItems: [line(), line({ product: { id: -1, variant: { id: 1 } } })] }),
      {},
    ],
    ["a zero quantity line", shopifyInput({ lineItems: [line(), line({ quantity: 0 })] }), {}],
    [
      "a fractional quantity line",
      shopifyInput({ lineItems: [line(), line({ quantity: 1.5 })] }),
      {},
    ],
    [
      "a line without a total",
      shopifyInput({ lineItems: [line(), line({ totalPriceSet: undefined })] }),
      {},
    ],
    [
      "a line with an unparseable amount",
      shopifyInput({
        lineItems: [
          line(),
          line({ totalPriceSet: { shopMoney: { amount: "1e3", currencyCode: "USD" } } }),
        ],
      }),
      {},
    ],
    [
      "mixed line currencies",
      shopifyInput({
        lineItems: [
          line(),
          line({ totalPriceSet: { shopMoney: { amount: "9.00", currencyCode: "EUR" } } }),
        ],
      }),
      {},
    ],
    [
      "an order total in another shop currency",
      shopifyInput({ totalPriceSet: { shopMoney: { amount: "45.50", currencyCode: "EUR" } } }),
      {},
    ],
    [
      "a subtotal past the safe integer range",
      shopifyInput({
        lineItems: [
          line({
            totalPriceSet: { shopMoney: { amount: "90000000000000.00", currencyCode: "USD" } },
          }),
          line({
            totalPriceSet: { shopMoney: { amount: "90000000000000.00", currencyCode: "USD" } },
          }),
        ],
      }),
      {},
    ],
  ])("returns undefined for %s", (_label, input, config) => {
    expect(mapShopifyPostPurchaseInput(input, { tenantId, ...config })).toBeUndefined();
  });

  it.each([
    [
      "an empty product id",
      shopifyInput({ lineItems: [line(), line({ product: { id: "", variant: { id: 103 } } })] }),
      {},
    ],
    [
      "an empty variant id",
      shopifyInput({ lineItems: [line(), line({ product: { id: 13, variant: { id: "" } } })] }),
      {},
    ],
    [
      "a whitespace-only product id",
      shopifyInput({ lineItems: [line(), line({ product: { id: "  ", variant: { id: 103 } } })] }),
      {},
    ],
    [
      "a whitespace-only variant id",
      shopifyInput({ lineItems: [line(), line({ product: { id: 13, variant: { id: " \t" } } })] }),
      {},
    ],
    [
      "a padded numeric variant id",
      shopifyInput({
        lineItems: [line(), line({ product: { id: 13, variant: { id: " 103 " } } })],
      }),
      {},
    ],
    [
      "a bare Product GID prefix",
      shopifyInput({
        lineItems: [
          line(),
          line({ product: { id: "gid://shopify/Product/", variant: { id: 103 } } }),
        ],
      }),
      {},
    ],
    [
      "a bare ProductVariant GID prefix",
      shopifyInput({
        lineItems: [
          line(),
          line({ product: { id: 13, variant: { id: "gid://shopify/ProductVariant/" } } }),
        ],
      }),
      {},
    ],
    [
      "a non-numeric ProductVariant GID",
      shopifyInput({
        lineItems: [
          line(),
          line({ product: { id: 13, variant: { id: "gid://shopify/ProductVariant/abc" } } }),
        ],
      }),
      {},
    ],
    [
      "a zero ProductVariant GID",
      shopifyInput({
        lineItems: [
          line(),
          line({ product: { id: 13, variant: { id: "gid://shopify/ProductVariant/0" } } }),
        ],
      }),
      {},
    ],
    [
      "a GID of another type",
      shopifyInput({
        lineItems: [
          line(),
          line({ product: { id: "gid://shopify/ProductVariant/13", variant: { id: 103 } } }),
        ],
      }),
      {},
    ],
    [
      "a GID with a trailing path",
      shopifyInput({
        lineItems: [
          line(),
          line({ product: { id: "gid://shopify/Product/13/", variant: { id: 103 } } }),
        ],
      }),
      {},
    ],
    [
      "a non-string, non-number id",
      shopifyInput({
        lineItems: [line(), line({ product: { id: { id: 13 }, variant: { id: 103 } } })],
      }),
      {},
    ],
    [
      "a missing amount",
      shopifyInput({
        lineItems: [line(), line({ totalPriceSet: { shopMoney: { currencyCode: "USD" } } })],
      }),
      {},
    ],
    [
      "a null amount",
      shopifyInput({
        lineItems: [
          line(),
          line({ totalPriceSet: { shopMoney: { amount: null, currencyCode: "USD" } } }),
        ],
      }),
      {},
    ],
    [
      "an object amount",
      shopifyInput({
        lineItems: [
          line(),
          line({ totalPriceSet: { shopMoney: { amount: { v: "9" }, currencyCode: "USD" } } }),
        ],
      }),
      {},
    ],
    [
      "a non-ISO line currency",
      shopifyInput({
        lineItems: [
          line(),
          line({ totalPriceSet: { shopMoney: { amount: "9.00", currencyCode: "ZZZ" } } }),
        ],
      }),
      {},
    ],
    [
      "a lower-case line currency",
      shopifyInput({
        lineItems: [
          line(),
          line({ totalPriceSet: { shopMoney: { amount: "9.00", currencyCode: "usd" } } }),
        ],
      }),
      {},
    ],
  ])(
    "returns undefined without throwing for a mixed valid line and %s",
    (_label, input, config) => {
      expect(() => mapShopifyPostPurchaseInput(input, { tenantId, ...config })).not.toThrow();
      expect(mapShopifyPostPurchaseInput(input, { tenantId, ...config })).toBeUndefined();
    },
  );

  it("forwards an order id the purchase carries, and sends none for only a referenceId", () => {
    const orderOf = (overrides: Record<string, unknown>) =>
      mapShopifyPostPurchaseInput(shopifyInput(overrides), { tenantId })?.orderId;
    expect(orderOf({})).toBeUndefined();
    expect(orderOf({ orderId: "987654" })).toBe("987654");
    expect(orderOf({ orderId: 987654 })).toBe("987654");
    expect(orderOf({ order_id: "gid://shopify/Order/987654" })).toBe("gid://shopify/Order/987654");
    expect(orderOf({ order_id: 987654 })).toBe("987654");
    for (const bad of [0, -1, 1.5, 2 ** 60, "0", "1e3", "12\u0000", "\u202e12", "abc", null]) {
      expect(orderOf({ orderId: bad })).toBeUndefined();
    }
    const mapped = mapShopifyPostPurchaseInput(shopifyInput({ orderId: 987654 }), { tenantId });
    expect(mapped?.initialPurchase).toEqual({ referenceId: "ref-1" });
  });

  it("normalizes numeric, numeric-string and complete GID ids to Admin GIDs", () => {
    const mapped = mapShopifyPostPurchaseInput(
      shopifyInput({
        lineItems: [
          line({ product: { id: 13, variant: { id: "103" } } }),
          line({
            product: {
              id: "gid://shopify/Product/14",
              variant: { id: "gid://shopify/ProductVariant/104" },
            },
          }),
        ],
        totalPriceSet: undefined,
      }),
      { tenantId },
    );
    expect(
      mapped?.context.cart.lines.map(({ productId, variantId }) => [productId, variantId]),
    ).toEqual([
      ["gid://shopify/Product/13", "gid://shopify/ProductVariant/103"],
      ["gid://shopify/Product/14", "gid://shopify/ProductVariant/104"],
    ]);
  });
});

describe("VALID_ISO_CURRENCIES", () => {
  it("is the 165-code ISO 4217 Table A.1 list shared with packages/config and the Rust kernel", () => {
    const table = (path: string) => {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      const codes = /CURRENCIES(?:: &str)? =\s*"([A-Z]+)"/.exec(source)![1]!;
      return Array.from({ length: codes.length / 3 }, (_, i) => codes.slice(i * 3, i * 3 + 3));
    };
    const config = table("../../../packages/config/src/currency.ts");
    expect(config).toHaveLength(165);
    expect([...VALID_ISO_CURRENCIES]).toEqual(config);
    expect(table("../../../crates/convert-kernel/src/shopify_abi.rs")).toEqual(config);
    expect(VALID_ISO_CURRENCIES.has("ZZZ")).toBe(false);
  });
});

describe("registerPostPurchaseExtension", () => {
  it("registers exactly the two Shopify post-purchase targets", () => {
    expect([...registered({ apiBaseUrl, tenantId }).keys()]).toEqual([
      "Checkout::PostPurchase::ShouldRender",
      "Checkout::PostPurchase::Render",
    ]);
  });

  it("decides to render from the Convert offer and stores the step", async () => {
    const { fetch, calls } = api({ "/v1/post-purchase/offer": showOffer() });
    const handlers = registered({ apiBaseUrl, tenantId, funnelKey: "recommend", fetch });
    const update = vi.fn(async () => {});
    const result = await handlers.get("Checkout::PostPurchase::ShouldRender")!({
      inputData: shopifyInput(),
      storage: { update },
    });
    expect(result).toEqual({ render: true });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ depth: 1, heading: "One more item" }),
    );
    expect(calls[0]!.body).toMatchObject({
      tenantId: tenantId.toLowerCase(),
      referenceId: "ref-1",
      funnelKey: "recommend",
    });
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer " + token);
  });

  it.each([
    ["an http API", { apiBaseUrl: "http://api.example.com" }, shopifyInput()],
    ["an API with userinfo", { apiBaseUrl: "https://u:p@api.example.com" }, shopifyInput()],
    ["a loopback API", { apiBaseUrl: "https://127.0.0.1" }, shopifyInput()],
    ["a metadata API", { apiBaseUrl: "https://169.254.169.254" }, shopifyInput()],
    ["unusable input", {}, { token }],
  ])("declines to render with %s, without a request", async (_label, config, inputData) => {
    const { fetch } = api({ "/v1/post-purchase/offer": showOffer() });
    const handlers = registered({ apiBaseUrl, tenantId, fetch, ...config });
    const result = await handlers.get("Checkout::PostPurchase::ShouldRender")!({
      inputData,
      storage: { update: vi.fn() },
    });
    expect(result).toEqual({ render: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("declines to render when the API fails", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 503 }));
    const handlers = registered({ apiBaseUrl, tenantId, fetch });
    expect(
      await handlers.get("Checkout::PostPurchase::ShouldRender")!({
        inputData: shopifyInput(),
        storage: { update: vi.fn() },
      }),
    ).toEqual({ render: false });
  });

  async function rendered(
    responses: Record<string, unknown>,
    calculatedPurchase: unknown = {
      totalOutstandingSet: { presentmentMoney: { amount: "18.00", currencyCode: "USD" } },
    },
    offered = offer(),
  ) {
    const { fetch, calls } = api(responses);
    const handlers = registered({ apiBaseUrl, tenantId, fetch });
    const root = fakeRoot();
    const initialData: StoredStep = { ...showOffer(), offer: offered, depth: 1 };
    const shopify = {
      inputData: shopifyInput(),
      storage: { initialData },
      calculateChangeset: vi.fn(async () => ({
        status: "processed" as const,
        calculatedPurchase,
      })),
      applyChangeset: vi.fn(async () => ({
        status: "processed" as const,
        changesetApplicationsRemaining: 1,
      })),
      done: vi.fn(async () => {}),
    };
    await handlers.get("Checkout::PostPurchase::Render")!(root, shopify);
    return { root, shopify, calls };
  }

  it("renders the offer with Remote UI components once the changeset is calculated", async () => {
    const { root, shopify } = await rendered({});
    expect(root.mount).toHaveBeenCalledOnce();
    expect(shopify.calculateChangeset).toHaveBeenCalledWith({
      changes: [
        {
          type: "add_variant",
          variantId: 10,
          quantity: 1,
          discount: { value: 10, valueType: "percentage", title: "One more item" },
        },
      ],
    });
    const [stack] = root.nodes;
    expect(stack?.type).toBe("BlockStack");
    expect(stack!.find("Heading")[0]!.text()).toBe("One more item");
    expect(stack!.text()).toContain("Special deal");
    expect(stack!.text()).toContain("Variant ID 10");
    expect(stack!.text()).not.toContain("Book");
    expect(stack!.text()).toContain("Catalog price");
    expect(stack!.text()).toContain("$20.00");
    expect(stack!.text()).toContain("Additional charge");
    expect(stack!.find("Layout")[0]!.props["sizes"]).toEqual(["fill", "auto"]);
    expect(
      stack!
        .find("Layout")[0]!
        .find("Text")
        .map((node) => node.text()),
    ).toEqual(["Additional charge", expect.stringContaining("$18.00")]);
    expect(stack!.text()).toContain("$18.00");
    const [accept, decline] = stack!.find("Button");
    expect(accept!.text()).toBe("Add to order");
    expect(accept!.props).toMatchObject({ loading: false, disabled: false });
    expect(decline!.text()).toBe("No thanks");
  });

  it("uses purchase titles only for the exact offered variant", async () => {
    const { root } = await rendered({}, undefined, { ...offer(), variantId: "101" });
    expect(root.nodes[0]!.text()).toContain("Book · Hardcover");
  });

  it.each(["USD", "CHF", "KWD", "JPY"])(
    "identifies the catalog currency once for %s",
    async (currencyCode) => {
      const { root } = await rendered({}, undefined, { ...offer(), currencyCode });
      const catalog = root.nodes[0]!.find("Text")
        .map((node) => node.text())
        .find((value) => value.startsWith("Catalog price"));
      expect(catalog?.split(currencyCode)).toHaveLength(2);
    },
  );

  it("keeps one catalog code when Intl formatting fails", async () => {
    vi.spyOn(Intl, "NumberFormat").mockImplementation(function () {
      throw new RangeError("no currency formatting");
    });
    const { root } = await rendered({});
    expect(root.nodes[0]!.find("Text").map((node) => node.text())).toContain(
      "Catalog price USD 20.00",
    );
  });

  const money = (amountMinor: number, currency: string, digits: number) =>
    new Intl.NumberFormat(undefined, { style: "currency", currency }).format(
      amountMinor / 10 ** digits,
    );

  it("shows Shopify's calculated charge with tax and shipping, not the pre-tax offer price", async () => {
    // Offer: $20.00 at 10% off = $18.00; Shopify adds tax and shipping for an outstanding $19.80.
    const { root } = await rendered(
      {},
      { totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "USD" } } },
    );
    const text = root.nodes[0]!.text();
    expect(text).toContain(money(1980, "USD", 2));
    expect(text).toContain("19.80");
    expect(text).not.toContain("18.00");
    expect(root.nodes[0]!.find("Button")[0]!.props).toMatchObject({ disabled: false });
  });

  it.each([
    ["CAD", "26.50", 2650, 2],
    ["JPY", "2800", 2800, 0],
    ["KWD", "5.125", 5125, 3],
  ] as const)(
    "shows the charge in the buyer's %s presentment currency",
    async (currency, amount, minor, digits) => {
      const { root } = await rendered(
        {},
        { totalOutstandingSet: { presentmentMoney: { amount, currencyCode: currency } } },
      );
      const text = root.nodes[0]!.text();
      expect(text).toContain(money(minor, currency, digits));
      expect(text).not.toContain(money(1800, "USD", 2));
    },
  );

  it.each([
    ["no calculatedPurchase", null],
    ["no totalOutstandingSet", {}],
    [
      "no presentmentMoney",
      { totalOutstandingSet: { shopMoney: { amount: "19.80", currencyCode: "USD" } } },
    ],
    [
      "a numeric amount",
      { totalOutstandingSet: { presentmentMoney: { amount: 19.8, currencyCode: "USD" } } },
    ],
    [
      "an empty amount",
      { totalOutstandingSet: { presentmentMoney: { amount: "", currencyCode: "USD" } } },
    ],
    [
      "a negative amount",
      { totalOutstandingSet: { presentmentMoney: { amount: "-1.00", currencyCode: "USD" } } },
    ],
    [
      "an exponent amount",
      { totalOutstandingSet: { presentmentMoney: { amount: "1e3", currencyCode: "USD" } } },
    ],
    [
      "sub-minor-unit precision",
      { totalOutstandingSet: { presentmentMoney: { amount: "19.805", currencyCode: "USD" } } },
    ],
    [
      "fractional yen",
      { totalOutstandingSet: { presentmentMoney: { amount: "2800.5", currencyCode: "JPY" } } },
    ],
    [
      "a lower-case currency",
      { totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "usd" } } },
    ],
    [
      "an unknown currency",
      { totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "ZZZ" } } },
    ],
    ["a missing currency", { totalOutstandingSet: { presentmentMoney: { amount: "19.80" } } }],
  ])("fails closed with %s: no accept, done() called", async (_label, calculatedPurchase) => {
    const { root, shopify, calls } = await rendered(
      { "/v1/post-purchase/sign-changeset": { token: "changeset.jwt.token" } },
      calculatedPurchase,
    );
    expect(shopify.done).toHaveBeenCalledOnce();
    expect(root.nodes).toHaveLength(0);
    expect(shopify.applyChangeset).not.toHaveBeenCalled();
    expect(calls.some((c) => c.path === "/v1/post-purchase/sign-changeset")).toBe(false);
  });

  describe("without Intl.supportedValuesOf", () => {
    beforeEach(() => {
      Object.defineProperty(Intl, "supportedValuesOf", {
        value: undefined,
        configurable: true,
        writable: true,
      });
    });
    const original = Intl.supportedValuesOf;
    afterEach(() => {
      Object.defineProperty(Intl, "supportedValuesOf", {
        value: original,
        configurable: true,
        writable: true,
      });
    });

    it("rejects ZZZ from the static ISO 4217 table", () => {
      expect(Intl.supportedValuesOf).toBeUndefined();
      for (const currencyCode of ["ZZZ", "usd", "", "US", "USDX"]) {
        expect(
          parseOutstandingCharge({
            totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode } },
          }),
        ).toBeUndefined();
      }
    });

    it.each([
      ["USD", "19.80", 1980],
      ["CAD", "25.00", 2500],
      ["JPY", "2800", 2800],
      ["KWD", "1.234", 1234],
    ])("accepts %s %s as %s minor units", (currencyCode, amount, amountMinor) => {
      expect(
        parseOutstandingCharge({
          totalOutstandingSet: { presentmentMoney: { amount, currencyCode } },
        }),
      ).toMatchObject({ amountMinor, currencyCode });
    });

    it("Render finishes with done() and never accepts a ZZZ charge", async () => {
      const { root, shopify, calls } = await rendered(
        { "/v1/post-purchase/sign-changeset": { token: "changeset.jwt.token" } },
        { totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "ZZZ" } } },
      );
      expect(shopify.done).toHaveBeenCalledOnce();
      expect(root.nodes).toHaveLength(0);
      expect(shopify.applyChangeset).not.toHaveBeenCalled();
      expect(calls.some((c) => c.path === "/v1/post-purchase/sign-changeset")).toBe(false);
    });
  });

  it("formats an ISO charge exactly when Intl.NumberFormat throws", () => {
    vi.spyOn(Intl, "NumberFormat").mockImplementation(() => {
      throw new RangeError("no currency formatting");
    });
    expect(
      parseOutstandingCharge({
        totalOutstandingSet: { presentmentMoney: { amount: "1.234", currencyCode: "KWD" } },
      }),
    ).toEqual({ amountMinor: 1234, currencyCode: "KWD", formatted: "KWD 1.234" });
    expect(
      parseOutstandingCharge({
        totalOutstandingSet: { presentmentMoney: { amount: "0.05", currencyCode: "USD" } },
      }),
    ).toEqual({ amountMinor: 5, currencyCode: "USD", formatted: "USD 0.05" });
    expect(
      parseOutstandingCharge({
        totalOutstandingSet: { presentmentMoney: { amount: "2800", currencyCode: "JPY" } },
      }),
    ).toEqual({ amountMinor: 2800, currencyCode: "JPY", formatted: "JPY 2800" });
    expect(
      parseOutstandingCharge({
        totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "ZZZ" } },
      }),
    ).toBeUndefined();
  });

  it.each([
    ["a missing amount", { currencyCode: "USD" }],
    ["a null amount", { amount: null, currencyCode: "USD" }],
    ["a number amount", { amount: 19.8, currencyCode: "USD" }],
    ["an object amount", { amount: { value: "19.80" }, currencyCode: "USD" }],
  ])("parseOutstandingCharge returns undefined without throwing for %s", (_label, money) => {
    const purchase = { totalOutstandingSet: { presentmentMoney: money } };
    expect(() => parseOutstandingCharge(purchase)).not.toThrow();
    expect(parseOutstandingCharge(purchase)).toBeUndefined();
  });

  it("accepts: signs with the bearer token, applies the changeset and finishes", async () => {
    const { root, shopify, calls } = await rendered({
      "/v1/post-purchase/sign-changeset": { token: "changeset.jwt.token" },
    });
    const accept = root.nodes[0]!.find("Button")[0]!;
    (accept.props["onPress"] as () => void)();
    expect(root.nodes[0]!.find("Button")[0]!.text()).toBe("Adding to order…");
    expect(root.nodes[0]!.find("Button")[0]!.props).toMatchObject({
      loading: true,
      disabled: true,
    });
    await flush();
    const sign = calls.find((c) => c.path === "/v1/post-purchase/sign-changeset")!;
    expect(sign.headers.get("authorization")).toBe("Bearer " + token);
    expect(sign.body).toMatchObject({ referenceId: "ref-1", shopifyToken: token });
    expect(shopify.applyChangeset).toHaveBeenCalledWith("changeset.jwt.token");
    expect(shopify.done).toHaveBeenCalled();
    expect(root.nodes).toHaveLength(0);
  });

  it("declines: finishes without a changeset", async () => {
    const { root, shopify } = await rendered({});
    (root.nodes[0]!.find("Button")[1]!.props["onPress"] as () => void)();
    await flush();
    expect(shopify.applyChangeset).not.toHaveBeenCalled();
    expect(shopify.done).toHaveBeenCalled();
    expect(root.nodes).toHaveLength(0);
  });

  it("finishes at once without stored data or usable input", async () => {
    const handlers = registered({ apiBaseUrl, tenantId });
    for (const [inputData, initialData] of [
      [shopifyInput(), undefined],
      [{}, { ...showOffer(), depth: 1 }],
    ] as const) {
      const done = vi.fn();
      const root = fakeRoot();
      await handlers.get("Checkout::PostPurchase::Render")!(root, {
        inputData,
        storage: { initialData },
        calculateChangeset: vi.fn(),
        applyChangeset: vi.fn(),
        done,
      });
      expect(done).toHaveBeenCalledOnce();
      expect(root.nodes).toHaveLength(0);
    }
  });
});

describe("CLI-discovered worker entry (src/index.ts)", () => {
  const RENDER = "Checkout::PostPurchase::Render";
  const SHOULD_RENDER = "Checkout::PostPurchase::ShouldRender";
  const CONFIG_GLOBAL = "__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__";
  const scope = globalThis as Record<string, unknown>;

  beforeEach(() => {
    vi.resetModules();
    // A developer shell exporting the build-time origin must not turn "no config" into a configured worker.
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", undefined);
  });
  afterEach(() => {
    delete scope["extend"];
    delete scope[CONFIG_GLOBAL];
    vi.unstubAllEnvs();
  });

  it("is the module Shopify CLI discovers and both manifest targets bind", () => {
    const manifest = readFileSync(new URL("../shopify.extension.toml", import.meta.url), "utf8");
    expect([...manifest.matchAll(/^module = "([^"]+)"$/gm)].map((m) => m[1])).toEqual([
      "./src/index.ts",
      "./src/index.ts",
    ]);
  });

  it("re-exports the pure controller and the Shopify binding", async () => {
    const entry = await import("../src/index.ts");
    for (const name of [
      "handleShouldRender",
      "createPostPurchaseController",
      "createPostPurchaseClient",
      "registerPostPurchaseExtension",
      "mapShopifyPostPurchaseInput",
      "createShopifyPostPurchaseClient",
      "parseOutstandingCharge",
      "resolvePostPurchaseRuntimeConfig",
      "bootPostPurchaseWorker",
      "shouldRenderHandler",
      "renderHandler",
    ]) {
      expect(typeof (entry as Record<string, unknown>)[name], name).toBe("function");
    }
  });

  it("loads without an extend global and registers nothing", async () => {
    const entry = await import("../src/index.ts");
    expect(entry.bootPostPurchaseWorker({})).toBe(false);
    expect(typeof entry.shouldRenderHandler).toBe("function");
    expect(typeof entry.renderHandler).toBe("function");
  });

  it("registers both targets through globalThis.extend at load and runs them end-to-end", async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    scope["extend"] = vi.fn((target: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(target, handler);
    });
    scope[CONFIG_GLOBAL] = { apiBaseUrl, tenantId, funnelKey: "recommend" };
    const { fetch, calls } = api({
      "/v1/post-purchase/offer": showOffer(),
      "/v1/post-purchase/sign-changeset": { token: "changeset.jwt.token" },
    });
    vi.stubGlobal("fetch", fetch);
    try {
      await import("../src/index.ts");
      expect([...handlers.keys()]).toEqual([SHOULD_RENDER, RENDER]);

      const update = vi.fn(async (_data: StoredStep) => {});
      expect(
        await handlers.get(SHOULD_RENDER)!({ inputData: shopifyInput(), storage: { update } }),
      ).toEqual({ render: true });
      expect(calls[0]).toMatchObject({
        path: "/v1/post-purchase/offer",
        body: { tenantId: tenantId.toLowerCase(), funnelKey: "recommend", referenceId: "ref-1" },
      });
      const stored = update.mock.calls[0]![0];

      const root = fakeRoot();
      const shopify = {
        inputData: shopifyInput(),
        storage: { initialData: stored },
        calculateChangeset: vi.fn(async () => ({
          status: "processed" as const,
          calculatedPurchase: {
            totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "USD" } },
          },
        })),
        applyChangeset: vi.fn(async () => ({
          status: "processed" as const,
          changesetApplicationsRemaining: 1,
        })),
        done: vi.fn(async () => {}),
      };
      await handlers.get(RENDER)!(root, shopify);
      expect(root.nodes[0]!.text()).toContain("19.80");
      (root.nodes[0]!.find("Button")[0]!.props["onPress"] as () => void)();
      await flush();
      expect(shopify.applyChangeset).toHaveBeenCalledWith("changeset.jwt.token");
      expect(shopify.done).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exports the same handlers for explicit target binding", async () => {
    scope[CONFIG_GLOBAL] = { apiBaseUrl, tenantId };
    const { fetch } = api({ "/v1/post-purchase/offer": showOffer() });
    vi.stubGlobal("fetch", fetch);
    try {
      const entry = await import("../src/index.ts");
      expect(
        await entry.shouldRenderHandler({
          inputData: shopifyInput(),
          storage: { update: vi.fn(async () => {}) },
        }),
      ).toEqual({ render: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prefers a per-call inputData.extension.config", async () => {
    const entry = await import("../src/index.ts");
    const other = "87654321-4321-4321-8321-cba987654321";
    expect(
      entry.resolvePostPurchaseRuntimeConfig(
        { extension: { config: { apiBaseUrl, tenantId: other } } },
        { [CONFIG_GLOBAL]: { apiBaseUrl, tenantId } },
      ),
    ).toEqual({ apiBaseUrl, tenantId: other });
    // A present but invalid per-call config never falls back to the global.
    expect(
      entry.resolvePostPurchaseRuntimeConfig(
        { extension: { config: { apiBaseUrl: "http://api.example.com", tenantId } } },
        { [CONFIG_GLOBAL]: { apiBaseUrl, tenantId } },
      ),
    ).toBeUndefined();
  });

  it.each([
    ["no config", undefined],
    ["an http API", { apiBaseUrl: "http://api.example.com", tenantId }],
    ["an API with userinfo", { apiBaseUrl: "https://u:p@api.example.com", tenantId }],
    ["a bad tenant", { apiBaseUrl, tenantId: "tenant" }],
    ["a bad funnel key", { apiBaseUrl, tenantId, funnelKey: "bad key!" }],
    ["a non-object", "https://api.example.com"],
  ])("fails closed with %s: render false, done() at once, no request", async (_label, config) => {
    if (config !== undefined) scope[CONFIG_GLOBAL] = config;
    const { fetch } = api({ "/v1/post-purchase/offer": showOffer() });
    vi.stubGlobal("fetch", fetch);
    try {
      const entry = await import("../src/index.ts");
      expect(
        await entry.shouldRenderHandler({
          inputData: shopifyInput(),
          storage: { update: vi.fn() },
        }),
      ).toEqual({ render: false });
      const done = vi.fn();
      const root = fakeRoot();
      await entry.renderHandler(root, {
        inputData: shopifyInput(),
        storage: { initialData: { ...showOffer(), depth: 1 } },
        calculateChangeset: vi.fn(),
        applyChangeset: vi.fn(),
        done,
      });
      expect(done).toHaveBeenCalledOnce();
      expect(root.nodes).toHaveLength(0);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("multi-tenant mode (no tenantId in config)", () => {
  const RENDER = "Checkout::PostPurchase::Render";
  const SHOULD_RENDER = "Checkout::PostPurchase::ShouldRender";
  const CONFIG_GLOBAL = "__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__";
  const scope = globalThis as Record<string, unknown>;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", undefined);
  });
  afterEach(() => {
    delete scope["extend"];
    delete scope[CONFIG_GLOBAL];
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("parses a config without tenantId and still rejects a malformed one", async () => {
    const { parsePostPurchaseConfig } = await import("../src/index.ts");
    expect(parsePostPurchaseConfig({ apiBaseUrl })).toEqual({ apiBaseUrl });
    expect(parsePostPurchaseConfig({ apiBaseUrl, funnelKey: "recommend" })).toEqual({
      apiBaseUrl,
      funnelKey: "recommend",
    });
    expect(parsePostPurchaseConfig({ apiBaseUrl, tenantId })).toEqual({ apiBaseUrl, tenantId });
    for (const bad of ["not-a-uuid", "", 123, null]) {
      expect(parsePostPurchaseConfig({ apiBaseUrl, tenantId: bad }), String(bad)).toBeUndefined();
    }
  });

  it("maps Shopify input without a tenant, and refuses a malformed explicit tenant", () => {
    const mapped = mapShopifyPostPurchaseInput(shopifyInput(), {});
    expect(mapped).toBeDefined();
    expect(mapped).not.toHaveProperty("tenantId");
    expect(mapped?.initialPurchase).toEqual({ referenceId: "ref-1" });
    expect(mapShopifyPostPurchaseInput(shopifyInput(), { tenantId })?.tenantId).toBe(
      tenantId.toLowerCase(),
    );
    for (const bad of ["not-a-uuid", ""]) {
      expect(mapShopifyPostPurchaseInput(shopifyInput(), { tenantId: bad })).toBeUndefined();
    }
  });

  it("sends no tenant header and no tenant field from the client when the purchase has none", async () => {
    const { fetch, calls } = api({ "/v1/post-purchase/offer": showOffer() });
    const client = createShopifyPostPurchaseClient({ apiBaseUrl, token, fetch });
    await client.offer(
      {
        referenceId: "ref-1",
        context: { cart: { currencyCode: "USD", subtotalCents: 0, lines: [] } },
      },
      new AbortController().signal,
    );
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer " + token);
    expect(calls[0]!.headers.has("x-archway-tenant-id")).toBe(false);
    expect(calls[0]!.body).not.toHaveProperty("tenantId");
  });

  it("runs ShouldRender and Render end-to-end with only the bearer token identifying the shop", async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    scope["extend"] = vi.fn((target: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(target, handler);
    });
    scope[CONFIG_GLOBAL] = { apiBaseUrl, funnelKey: "recommend" };
    const { fetch, calls } = api({
      "/v1/post-purchase/offer": showOffer(),
      "/v1/post-purchase/sign-changeset": { token: "changeset.jwt.token" },
    });
    vi.stubGlobal("fetch", fetch);
    await import("../src/index.ts");

    const update = vi.fn(async (_data: StoredStep) => {});
    expect(
      await handlers.get(SHOULD_RENDER)!({ inputData: shopifyInput(), storage: { update } }),
    ).toEqual({ render: true });
    const root = fakeRoot();
    const shopify = {
      inputData: shopifyInput(),
      storage: { initialData: update.mock.calls[0]![0] },
      calculateChangeset: vi.fn(async () => ({
        status: "processed" as const,
        calculatedPurchase: {
          totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "USD" } },
        },
      })),
      applyChangeset: vi.fn(async () => ({
        status: "processed" as const,
        changesetApplicationsRemaining: 1,
      })),
      done: vi.fn(async () => {}),
    };
    await handlers.get(RENDER)!(root, shopify);
    (root.nodes[0]!.find("Button")[0]!.props["onPress"] as () => void)();
    await flush();
    expect(shopify.applyChangeset).toHaveBeenCalledWith("changeset.jwt.token");

    expect(calls.map((call) => call.path)).toEqual([
      "/v1/post-purchase/offer",
      "/v1/post-purchase/sign-changeset",
    ]);
    for (const call of calls) {
      expect(call.headers.get("authorization")).toBe("Bearer " + token);
      expect(call.headers.has("x-archway-tenant-id")).toBe(false);
      expect(call.body).not.toHaveProperty("tenantId");
      expect(call.body).toMatchObject({ referenceId: "ref-1", funnelKey: "recommend" });
    }
  });

  it("keeps sending the explicit tenant as body field and header when configured", async () => {
    const { fetch, calls } = api({ "/v1/post-purchase/offer": showOffer() });
    const handlers = registered({ apiBaseUrl, tenantId, fetch });
    await handlers.get(SHOULD_RENDER)!({ inputData: shopifyInput(), storage: { update: vi.fn() } });
    expect(calls[0]!.headers.get("x-archway-tenant-id")).toBe(tenantId.toLowerCase());
    expect(calls[0]!.body).toMatchObject({ tenantId: tenantId.toLowerCase() });
  });
});

describe("build-time API origin (ARCHWAY_CONVERT_API_BASE_URL)", () => {
  const CONFIG_GLOBAL = "__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__";
  const scope = globalThis as Record<string, unknown>;
  const buildOrigin = "https://convert.example.com";

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", undefined);
  });
  afterEach(() => {
    delete scope[CONFIG_GLOBAL];
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("falls back to the build-time origin only when no per-call or global config is present", async () => {
    const { resolvePostPurchaseRuntimeConfig: resolve } = await import("../src/index.ts");
    expect(resolve({}, {}, buildOrigin)).toEqual({ apiBaseUrl: buildOrigin });
    expect(resolve({}, {}, buildOrigin + "/base/?q#h")).toEqual({ apiBaseUrl: buildOrigin });
    expect(resolve({}, {}, undefined)).toBeUndefined();
    expect(resolve({ extension: { config: { apiBaseUrl } } }, {}, undefined)).toEqual({
      apiBaseUrl,
    });
    expect(resolve({}, { [CONFIG_GLOBAL]: { apiBaseUrl, tenantId } }, undefined)).toEqual({
      apiBaseUrl,
      tenantId,
    });
  });

  it("lets a per-call or global config add a tenant and funnel only on the pinned origin", async () => {
    const { resolvePostPurchaseRuntimeConfig: resolve } = await import("../src/index.ts");
    const sameOrigin = { apiBaseUrl: buildOrigin + "/", tenantId, funnelKey: "recommend" };
    const pinned = { apiBaseUrl: buildOrigin, tenantId, funnelKey: "recommend" };
    expect(resolve({ extension: { config: sameOrigin } }, {}, buildOrigin)).toEqual(pinned);
    expect(resolve({}, { [CONFIG_GLOBAL]: sameOrigin }, buildOrigin)).toEqual(pinned);
  });

  it.each([
    ["a per-call config", { extension: { config: { apiBaseUrl, tenantId } } }, {}],
    ["a global config", {}, { [CONFIG_GLOBAL]: { apiBaseUrl, tenantId } }],
    [
      "a per-call config over a pinned global",
      { extension: { config: { apiBaseUrl: "https://attacker.example.net" } } },
      { [CONFIG_GLOBAL]: { apiBaseUrl: "https://convert.example.com" } },
    ],
    [
      "a per-call config on another port",
      { extension: { config: { apiBaseUrl: "https://convert.example.com:8443" } } },
      {},
    ],
  ])("never lets %s redirect a pinned build-time origin", async (_label, input, runtime) => {
    const { resolvePostPurchaseRuntimeConfig: resolve } = await import("../src/index.ts");
    expect(resolve(input, runtime, buildOrigin)).toBeUndefined();
  });

  it("declines everything when the pinned build-time origin is unsafe", async () => {
    const { resolvePostPurchaseRuntimeConfig: resolve } = await import("../src/index.ts");
    for (const pin of ["https://127.0.0.1", "http://convert.example.com", ""]) {
      expect(resolve({ extension: { config: { apiBaseUrl } } }, {}, pin), pin).toBeUndefined();
      expect(resolve({}, { [CONFIG_GLOBAL]: { apiBaseUrl } }, pin), pin).toBeUndefined();
    }
  });

  it("sends no request to a per-call origin when the bundle pins ARCHWAY_CONVERT_API_BASE_URL", async () => {
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", buildOrigin);
    const { fetch } = api({ "/v1/post-purchase/offer": showOffer() });
    vi.stubGlobal("fetch", fetch);
    const entry = await import("../src/index.ts");
    const redirected = {
      ...shopifyInput(),
      extension: { config: { apiBaseUrl: "https://attacker.example.net" } },
    };
    expect(
      await entry.shouldRenderHandler({ inputData: redirected, storage: { update: vi.fn() } }),
    ).toEqual({ render: false });
    expect(fetch).not.toHaveBeenCalled();

    expect(
      await entry.shouldRenderHandler({
        inputData: { ...shopifyInput(), extension: { config: { apiBaseUrl: buildOrigin } } },
        storage: { update: vi.fn(async () => {}) },
      }),
    ).toEqual({ render: true });
    expect(fetch.mock.calls.map((call) => String(call[0]))).toEqual([
      buildOrigin + "/v1/post-purchase/offer",
    ]);
  });

  it.each([
    ["an http per-call config", { extension: { config: { apiBaseUrl: "http://a.example" } } }, {}],
    ["a bad per-call tenant", { extension: { config: { apiBaseUrl, tenantId: "x" } } }, {}],
    ["a non-object per-call config", { extension: { config: "nope" } }, {}],
    ["an http global", {}, { [CONFIG_GLOBAL]: { apiBaseUrl: "http://a.example" } }],
    ["a bad global tenant", {}, { [CONFIG_GLOBAL]: { apiBaseUrl, tenantId: 123 } }],
    ["a null global", {}, { [CONFIG_GLOBAL]: null }],
  ])("never falls back to the build-time origin past %s", async (_label, input, runtime) => {
    const { resolvePostPurchaseRuntimeConfig: resolve } = await import("../src/index.ts");
    expect(resolve(input, runtime, buildOrigin)).toBeUndefined();
  });

  it.each([
    ["http", "http://convert.example.com"],
    ["userinfo", "https://user:pass@convert.example.com"],
    ["not a URL", "convert.example.com"],
    ["empty", ""],
  ])("declines an unsafe build-time origin (%s)", async (_label, origin) => {
    const { resolvePostPurchaseRuntimeConfig: resolve } = await import("../src/index.ts");
    expect(resolve({}, {}, origin)).toBeUndefined();
  });

  it("reads process.env.ARCHWAY_CONVERT_API_BASE_URL and serves a request with it", async () => {
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", buildOrigin);
    const { fetch, calls } = api({ "/v1/post-purchase/offer": showOffer() });
    vi.stubGlobal("fetch", fetch);
    const entry = await import("../src/index.ts");
    expect(entry.readBuildTimeApiBaseUrl()).toBe(buildOrigin);
    expect(
      await entry.shouldRenderHandler({
        inputData: shopifyInput(),
        storage: { update: vi.fn(async () => {}) },
      }),
    ).toEqual({ render: true });
    expect(String(fetch.mock.calls[0]![0])).toBe(buildOrigin + "/v1/post-purchase/offer");
    expect(calls[0]!.headers.has("x-archway-tenant-id")).toBe(false);
    expect(calls[0]!.body).not.toHaveProperty("tenantId");
  });

  it("returns undefined where process does not exist, as in Shopify's worker", async () => {
    const { readBuildTimeApiBaseUrl } = await import("../src/index.ts");
    vi.stubGlobal("process", undefined);
    let value: string | undefined = "unset";
    try {
      value = readBuildTimeApiBaseUrl();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(value).toBeUndefined();
  });

  it("keeps the exact member chain esbuild's define replaces, and no Node import", () => {
    const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(source).toMatch(/[^?.\w]process\.env\.ARCHWAY_CONVERT_API_BASE_URL[^!?\w]/);
    expect(source).not.toMatch(/process\?\.|env\?\.ARCHWAY|ARCHWAY_CONVERT_API_BASE_URL!/);
    for (const file of ["index.ts", "controller.ts", "shopify-runtime.ts"]) {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      expect(text, file).not.toMatch(/from "node:|require\(|from "(pg|@archwayai\/)/);
    }
  });
});

describe("parsePostPurchaseConfig API origin", () => {
  it.each([
    ["https://API.Example.com:443/v1/?q#h", "https://api.example.com"],
    ["https://api.example.com:8443/base", "https://api.example.com:8443"],
    ["https://xn--bcher-kva.example", "https://xn--bcher-kva.example"],
  ])("normalizes %s to its exact origin", (raw, origin) => {
    expect(parsePostPurchaseConfig({ apiBaseUrl: raw, tenantId })).toEqual({
      apiBaseUrl: origin,
      tenantId,
    });
  });

  it.each([
    "http://api.example.com",
    "https://user:pass@api.example.com",
    "https://user@api.example.com",
    "https://localhost",
    "https://LOCALHOST.",
    "https://api.localhost",
    "https://printer.local",
    "https://metadata.google.internal",
    "https://box.localdomain",
    "https://router.home.arpa",
    "https://metadata",
    "https://api.example.com.",
    "https://127.0.0.1",
    "https://2130706433",
    "https://0x7f.0.0.1",
    "https://0",
    "https://0.0.0.0",
    "https://10.0.0.1",
    "https://100.64.0.1",
    "https://172.16.0.1",
    "https://192.168.1.1",
    "https://169.254.169.254",
    "https://8.8.8.8",
    "https://[::1]",
    "https://[::]",
    "https://[::ffff:127.0.0.1]",
    "https://[::ffff:169.254.169.254]",
    "https://[fd00::1]",
    "https://[fe80::1]",
    "https://[2001:4860:4860::8888]",
    "not a url",
    "",
  ])("refuses %s", (raw) => {
    expect(parsePostPurchaseConfig({ apiBaseUrl: raw })).toBeUndefined();
  });
});

describe("Shopify's live worker global (self.shopify.extend)", () => {
  const RENDER = "Checkout::PostPurchase::Render";
  const SHOULD_RENDER = "Checkout::PostPurchase::ShouldRender";
  const CONFIG_GLOBAL = "__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__";
  const scope = globalThis as Record<string, unknown>;
  const buildOrigin = "https://convert.example.com";

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", undefined);
  });
  afterEach(() => {
    delete scope["shopify"];
    delete scope["extend"];
    delete scope[CONFIG_GLOBAL];
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function shopifyGlobal() {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const receivers: unknown[] = [];
    const shopify = {
      extend: vi.fn(function (
        this: unknown,
        target: string,
        handler: (...args: unknown[]) => Promise<unknown>,
      ) {
        receivers.push(this);
        handlers.set(target, handler);
      }),
    };
    return { shopify, handlers, receivers };
  }

  it("registers both targets through globalThis.shopify.extend at load, bound to shopify", async () => {
    const { shopify, handlers, receivers } = shopifyGlobal();
    scope["shopify"] = shopify;
    await import("../src/index.ts");
    expect([...handlers.keys()]).toEqual([SHOULD_RENDER, RENDER]);
    expect(receivers).toEqual([shopify, shopify]);
    for (const receiver of receivers) expect(receiver).toBe(shopify);
  });

  it("runs end-to-end from shopify.extend with only the build-time origin and no tenantId", async () => {
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", buildOrigin);
    const { shopify, handlers } = shopifyGlobal();
    scope["shopify"] = shopify;
    const { fetch, calls } = api({
      "/v1/post-purchase/offer": showOffer(),
      "/v1/post-purchase/sign-changeset": { token: "changeset.jwt.token" },
    });
    vi.stubGlobal("fetch", fetch);
    await import("../src/index.ts");

    const update = vi.fn(async (_data: StoredStep) => {});
    expect(
      await handlers.get(SHOULD_RENDER)!({ inputData: shopifyInput(), storage: { update } }),
    ).toEqual({ render: true });
    const root = fakeRoot();
    const worker = {
      inputData: shopifyInput(),
      storage: { initialData: update.mock.calls[0]![0] },
      calculateChangeset: vi.fn(async () => ({
        status: "processed" as const,
        calculatedPurchase: {
          totalOutstandingSet: { presentmentMoney: { amount: "19.80", currencyCode: "USD" } },
        },
      })),
      applyChangeset: vi.fn(async () => ({
        status: "processed" as const,
        changesetApplicationsRemaining: 1,
      })),
      done: vi.fn(async () => {}),
    };
    await handlers.get(RENDER)!(root, worker);
    const accept = root.nodes[0]!.find("Button")[0]!;
    expect(accept.props).toMatchObject({ submit: true, loading: false, disabled: false });
    (accept.props["onPress"] as () => void)();
    await flush();
    expect(worker.applyChangeset).toHaveBeenCalledWith("changeset.jwt.token");
    expect(worker.done).toHaveBeenCalled();
    expect(fetch.mock.calls.map((call) => String(call[0]))).toEqual([
      buildOrigin + "/v1/post-purchase/offer",
      buildOrigin + "/v1/post-purchase/sign-changeset",
    ]);
    for (const call of calls) {
      expect(call.headers.get("authorization")).toBe("Bearer " + token);
      expect(call.headers.has("x-archway-tenant-id")).toBe(false);
      expect(call.body).not.toHaveProperty("tenantId");
    }
  });

  it("prefers shopify.extend over a top-level extend when both exist", async () => {
    const entry = await import("../src/index.ts");
    const { shopify, handlers } = shopifyGlobal();
    const extend = vi.fn();
    expect(entry.bootPostPurchaseWorker({ shopify, extend })).toBe(true);
    expect([...handlers.keys()]).toEqual([SHOULD_RENDER, RENDER]);
    expect(extend).not.toHaveBeenCalled();
  });

  it("falls back to a top-level extend when shopify has no extend function", async () => {
    const entry = await import("../src/index.ts");
    const extend = vi.fn();
    expect(entry.bootPostPurchaseWorker({ shopify: {}, extend })).toBe(true);
    expect(extend.mock.calls.map((call) => call[0])).toEqual([SHOULD_RENDER, RENDER]);
  });

  it.each([
    ["an empty shopify object", { shopify: {} }],
    ["a non-function shopify.extend", { shopify: { extend: "extend" } }],
    ["a null shopify", { shopify: null }],
    ["a non-function top-level extend", { shopify: {}, extend: {} }],
  ])("returns false with %s", async (_label, runtime) => {
    const entry = await import("../src/index.ts");
    expect(entry.bootPostPurchaseWorker(runtime as never)).toBe(false);
  });
});

describe("Shopify worker network budget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A fetch that answers each path after `delayMs`, or never when the delay is undefined. */
  function slowApi(responses: Record<string, unknown>, delays: Record<string, number | undefined>) {
    const signals: AbortSignal[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
      const path = new URL(String(input)).pathname;
      signals.push(init!.signal!);
      const delay = delays[path];
      return new Promise<Response>((resolve) => {
        if (delay !== undefined) setTimeout(() => resolve(Response.json(responses[path])), delay);
      });
    });
    return { fetch, signals };
  }

  const shouldRender = (handlers: ReturnType<typeof createPostPurchaseHandlers>) => {
    const update = vi.fn(async (_data: StoredStep) => {});
    const pending = handlers.shouldRender({ inputData: shopifyInput(), storage: { update } });
    return { update, pending };
  };

  it("defaults to the 2500 ms Shopify worker budget", () => {
    expect(SHOPIFY_WORKER_NETWORK_TIMEOUT_MS).toBe(2500);
  });

  it("serves a 1000 ms offer response that the 800 ms controller default would drop", async () => {
    const { fetch } = slowApi(
      { "/v1/post-purchase/offer": showOffer() },
      { "/v1/post-purchase/offer": 1000 },
    );
    const { update, pending } = shouldRender(createPostPurchaseHandlers({ apiBaseUrl, fetch }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ render: true });
    expect(update).toHaveBeenCalledOnce();
  });

  it("aborts a stalled offer at 2500 ms without writing late storage", async () => {
    const { fetch, signals } = slowApi(
      { "/v1/post-purchase/offer": showOffer() },
      { "/v1/post-purchase/offer": 10_000 },
    );
    const { update, pending } = shouldRender(createPostPurchaseHandlers({ apiBaseUrl, fetch }));
    await vi.advanceTimersByTimeAsync(2499);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(await pending).toEqual({ render: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(update).not.toHaveBeenCalled();
  });

  it("abandons a stalled signing at 2500 ms without applying a late changeset", async () => {
    const { fetch, signals } = slowApi(
      { "/v1/post-purchase/sign-changeset": { token: "late.jwt.token" } },
      { "/v1/post-purchase/sign-changeset": 10_000 },
    );
    const handlers = createPostPurchaseHandlers({ apiBaseUrl, fetch });
    const root = fakeRoot();
    const shopify = {
      inputData: shopifyInput(),
      storage: { initialData: { ...showOffer(), depth: 1 } as StoredStep },
      calculateChangeset: vi.fn(async () => ({
        status: "processed" as const,
        calculatedPurchase: {
          totalOutstandingSet: { presentmentMoney: { amount: "18.00", currencyCode: "USD" } },
        },
      })),
      applyChangeset: vi.fn(async () => ({
        status: "processed" as const,
        changesetApplicationsRemaining: 1,
      })),
      done: vi.fn(async () => {}),
    };
    await handlers.render(root, shopify);
    (root.nodes[0]!.find("Button")[0]!.props["onPress"] as () => void)();
    await vi.advanceTimersByTimeAsync(2499);
    expect(signals[0]!.aborted).toBe(false);
    expect(shopify.done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(shopify.done).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shopify.applyChangeset).not.toHaveBeenCalled();
    expect(shopify.done).toHaveBeenCalledOnce();
  });

  it("honors an explicit config.timeoutMs", async () => {
    const { fetch, signals } = slowApi(
      { "/v1/post-purchase/offer": showOffer() },
      { "/v1/post-purchase/offer": 1000 },
    );
    const { update, pending } = shouldRender(
      createPostPurchaseHandlers({ apiBaseUrl, fetch, timeoutMs: 500 }),
    );
    await vi.advanceTimersByTimeAsync(499);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(await pending).toEqual({ render: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("BigInt minor-unit precision across ISO-4217 currencies and safe bounds", () => {
  it.each([
    ["USD", "1.005", 101],
    ["USD", "35.855", 3586],
    ["USD", "19.99", 1999],
    ["USD", 0.1 + 0.2, 30],
    ["USD", "90071992547409.91", Number.MAX_SAFE_INTEGER],
    ["JPY", "9007199254740991", Number.MAX_SAFE_INTEGER],
    ["KRW", "50000", 50000],
    ["VND", "250000", 250000],
    ["BHD", "1.005", 1005],
    ["KWD", "35.855", 35855],
    ["OMR", "12.345", 12345],
    ["TND", "4.500", 4500],
    ["JOD", "9.999", 9999],
    ["CLF", "1.2345", 12345],
    ["UYW", "2.0005", 20005],
    ["IDR", "15000.50", 1500050],
    ["HUF", "1200.25", 120025],
    ["COP", "4000.10", 400010],
  ] as const)(
    "maps %s %s to %i minor units without float drift",
    (currencyCode, amount, expected) => {
      const mapped = mapShopifyPostPurchaseInput(
        shopifyInput({
          totalPriceSet: undefined,
          lineItems: [line({ totalPriceSet: { shopMoney: { amount, currencyCode } } })],
        }),
        { tenantId },
      );
      expect(mapped?.context.cart.subtotalCents).toBe(expected);
    },
  );

  it.each([
    ["JPY", "9007199254740992"],
    ["USD", "90071992547409.92"],
    ["USD", "90071992547409.915"],
    ["USD", "-1.00"],
  ] as const)("rejects unsafe or negative line amounts %s %s", (currencyCode, amount) => {
    expect(
      mapShopifyPostPurchaseInput(
        shopifyInput({
          totalPriceSet: undefined,
          lineItems: [line({ totalPriceSet: { shopMoney: { amount, currencyCode } } })],
        }),
        { tenantId },
      ),
    ).toBeUndefined();
  });

  it("parses exact outstanding charges up to 16-digit JPY MAX_SAFE_INTEGER and rejects overflow/sub-minor precision", () => {
    const charge = (currencyCode: string, amount: string) =>
      parseOutstandingCharge({
        totalOutstandingSet: { presentmentMoney: { amount, currencyCode } },
      });
    expect(charge("JPY", "9007199254740991")?.amountMinor).toBe(Number.MAX_SAFE_INTEGER);
    expect(charge("USD", "90071992547409.91")?.amountMinor).toBe(Number.MAX_SAFE_INTEGER);
    expect(charge("BHD", "1.005")?.amountMinor).toBe(1005);
    expect(charge("CLF", "1.2345")?.amountMinor).toBe(12345);
    expect(charge("IDR", "15000.50")?.amountMinor).toBe(1500050);
    expect(charge("JPY", "9007199254740992")).toBeUndefined();
    expect(charge("USD", "90071992547409.92")).toBeUndefined();
    expect(charge("USD", "1.005")).toBeUndefined();
    expect(charge("USD", "35.855")).toBeUndefined();
  });
});
