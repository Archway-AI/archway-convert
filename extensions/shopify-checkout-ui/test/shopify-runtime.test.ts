/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import checkoutEntry from "../src/checkout.ts";
import orderStatusEntry from "../src/order-status.ts";
import thankYouEntry from "../src/thank-you.ts";
import {
  createShopifySessionClient,
  ISO_CURRENCY_DIGITS,
  mountThankYou,
  readBuildTimeApiBaseUrl,
  readShopifyRenderRequest,
  renderBlocksToPolarisRoot,
  runCheckoutExtension,
  runOrderStatusExtension,
  runThankYouExtension,
  toMinorUnits,
  TIMEOUT_MS,
  type CheckoutBlock,
  type CheckoutClient,
  type CheckoutController,
  type RuntimeDocument,
  type RuntimeElement,
  type ShopifyCartLine,
  type ShopifyCheckoutRuntimeApi,
} from "../src/index.ts";

const tenantId = "00000000-0000-4000-b000-000000000001";
const apiBaseUrl = "https://api.example.com";
const orderGid = "gid://shopify/Order/12";

class FakeElement implements RuntimeElement {
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  textContent: string | null = null;
  value?: unknown;
  values?: unknown;
  readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  set innerHTML(_value: string) {
    throw new Error("innerHTML is forbidden");
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  appendChild(child: RuntimeElement) {
    this.children.push(child as FakeElement);
    return child;
  }
  removeChild(child: never) {
    this.children.splice(this.children.indexOf(child), 1);
    return child;
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  click() {
    for (const listener of this.listeners.get("click") ?? []) listener({ currentTarget: this });
  }
  all(tag: string): FakeElement[] {
    return this.children.flatMap((c) => [...(c.tag === tag ? [c] : []), ...c.all(tag)]);
  }
  text(): string {
    return [this.textContent ?? "", ...this.children.map((c) => c.text())].join(" ").trim();
  }
  button(label: string): FakeElement {
    const found = this.all("s-button").find((b) => b.textContent === label);
    if (!found) throw new Error("no button " + label);
    return found;
  }
}

function fakeDocument(): RuntimeDocument & { body: FakeElement } {
  return { body: new FakeElement("body"), createElement: (tag) => new FakeElement(tag) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function cartLine(overrides: Record<string, unknown> = {}) {
  return {
    id: "gid://shopify/CartLine/2",
    quantity: 1,
    merchandise: {
      id: "gid://shopify/ProductVariant/8",
      product: { id: "gid://shopify/Product/4" },
    },
    cost: { totalAmount: { amount: "5.00", currencyCode: "USD" } },
    ...overrides,
  } as unknown as ShopifyCartLine;
}

function shopifyApi(overrides: Partial<ShopifyCheckoutRuntimeApi> = {}): ShopifyCheckoutRuntimeApi {
  return {
    settings: { value: { tenant_id: tenantId, slot: "after_details" } },
    lines: {
      value: [
        {
          id: "gid://shopify/CartLine/1",
          quantity: 2,
          merchandise: {
            id: "gid://shopify/ProductVariant/7",
            product: { id: "gid://shopify/Product/3" },
          },
          cost: { totalAmount: { amount: "24.68", currencyCode: "USD" } },
          attributes: [{ key: "Name", value: "Ada" }],
        },
      ],
    },
    cost: { subtotalAmount: { value: { amount: "24.68", currencyCode: "USD" } } },
    localization: {
      country: { value: { isoCode: "US" } },
      currency: { value: { isoCode: "USD" } },
    },
    checkoutToken: { value: "checkout-token" },
    orderConfirmation: { value: { order: { id: orderGid } } },
    order: { value: { id: "gid://shopify/Order/99" } },
    sessionToken: { get: vi.fn(async () => "header.payload.signature") },
    applyCartLinesChange: vi.fn(async () => ({ type: "success" as const })),
    ...overrides,
  };
}

function serverFetch(
  blocks: CheckoutBlock[],
  submitAnswer: unknown = { status: "recorded", metafield: "written" },
) {
  const requests: {
    path: string;
    body: Record<string, unknown>;
    headers: Headers;
    init: RequestInit;
  }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    requests.push({
      path,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      headers: new Headers(init?.headers),
      init: init!,
    });
    if (path === "/v1/checkout-blocks/render") {
      return Response.json({
        tenantId,
        slot: "after_details",
        contract: "CHECKOUTBLOCKS1",
        failOpen: false,
        blocks,
      });
    }
    if (path === "/v1/surveys/submit") return Response.json(submitAnswer);
    return Response.json({ status: "recorded" });
  });
  return { fetch, requests };
}

beforeEach(() => {
  vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", apiBaseUrl);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("createShopifySessionClient", () => {
  it("sends a fresh session token on every call and no signature or provider secret", async () => {
    let n = 0;
    const getSessionToken = vi.fn(async () => `tok.en.${++n}`);
    const { fetch, requests } = serverFetch([]);
    const client = createShopifySessionClient({ apiBaseUrl, getSessionToken, fetch });
    await client.trackEvent({
      tenantId,
      blockKey: "b",
      cartToken: "c",
      slot: "s",
      surface: "checkout",
      event: "accept",
      variantId: "v",
    });
    await client.recordSurveyImpression({
      tenantId,
      surveyKey: "k",
      orderId: "1",
      surface: "thank_you",
      slot: "s",
    });
    expect(getSessionToken).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.get("authorization"))).toEqual([
      "Bearer tok.en.1",
      "Bearer tok.en.2",
    ]);
    for (const { headers, init } of requests) {
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("x-archway-tenant-id")).toBe(tenantId);
      expect(headers.get("x-archway-signature")).toBeNull();
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
    }
    expect(requests.map((r) => r.path)).toEqual([
      "/v1/checkout-blocks/event",
      "/v1/surveys/impression",
    ]);
  });

  it("echoes the survey key and order on submit", async () => {
    const { fetch } = serverFetch([], { status: "recorded", metafield: "written" });
    const client = createShopifySessionClient({
      apiBaseUrl,
      getSessionToken: async () => "a.b.c",
      fetch,
    });
    expect(
      await client.submitSurvey({ tenantId, surveyKey: "k", orderId: "1", freeText: "x" }),
    ).toEqual({ surveyKey: "k", orderId: "1", status: "recorded", metafield: "written" });
  });

  it.each([
    "http://api.example.com",
    "https://user:pw@api.example.com",
    "https://127.0.0.1",
    "https://localhost",
    "https://[::1]",
    "https://169.254.169.254",
  ])("refuses the origin %s before asking for a token", async (base) => {
    const getSessionToken = vi.fn(async () => "a.b.c");
    const client = createShopifySessionClient({
      apiBaseUrl: base,
      getSessionToken,
      fetch: vi.fn(),
    });
    await expect(
      client.clarifySurvey({ tenantId, surveyKey: "k", orderId: "1", freeText: "x" }),
    ).rejects.toThrow(/origin/);
    expect(getSessionToken).not.toHaveBeenCalled();
  });

  it("refuses a token with header-breaking characters and a failed response", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("no", { status: 401 }));
    const bad = createShopifySessionClient({
      apiBaseUrl,
      getSessionToken: async () => "a\r\nb",
      fetch,
    });
    await expect(bad.renderBlock({} as never)).rejects.toThrow(/session token/);
    expect(fetch).not.toHaveBeenCalled();
    const good = createShopifySessionClient({
      apiBaseUrl,
      getSessionToken: async () => "a.b.c",
      fetch,
    });
    await expect(good.renderBlock({ tenantId } as never)).rejects.toThrow(/failed/);
  });

  it("counts a slow session token against the 800 ms deadline", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createShopifySessionClient({
      apiBaseUrl,
      getSessionToken: () => new Promise((r) => setTimeout(() => r("a.b.c"), TIMEOUT_MS + 50)),
      fetch,
    });
    const pending = expect(client.renderBlock({ tenantId } as never)).rejects.toThrow(/deadline/);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 100);
    await pending;
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("toMinorUnits", () => {
  it.each([
    ["24.68", "USD", 2468],
    [19.99, "USD", 1999],
    ["19.99", "USD", 1999],
    ["1.005", "USD", 101],
    [1.005, "USD", 101],
    ["35.855", "USD", 3586],
    [35.855, "USD", 3586],
    [0.1 + 0.2, "USD", 30],
    ["1500", "JPY", 1500],
    [1500, "JPY", 1500],
    ["9007199254740991", "JPY", Number.MAX_SAFE_INTEGER],
    ["90071992547409.91", "USD", Number.MAX_SAFE_INTEGER],
    ["50000", "KRW", 50000],
    ["250000", "VND", 250000],
    ["1.005", "BHD", 1005],
    ["1.234", "KWD", 1234],
    ["35.855", "OMR", 35855],
    ["4.500", "TND", 4500],
    ["9.999", "JOD", 9999],
    ["1.2345", "CLF", 12345],
    ["2.0005", "UYW", 20005],
    ["15000.50", "IDR", 1500050],
    ["1200.25", "HUF", 120025],
    ["4000.10", "COP", 400010],
    ["0.005", "USD", 1],
    ["7", "USD", 700],
  ] as const)("converts %s %s to %s", (amount, currency, expected) => {
    expect(toMinorUnits(amount, currency)).toBe(expected);
  });

  it.each([
    ["-1", "USD"],
    ["1e5", "USD"],
    ["abc", "USD"],
    [Number.NaN, "USD"],
    ["1", "usd"],
    [1e21, "USD"],
    ["9007199254740992", "JPY"],
    ["90071992547409.92", "USD"],
    ["90071992547409.915", "USD"],
    ["9007199254740.992", "KWD"],
    ["900719925474.0992", "CLF"],
  ] as const)("refuses %s %s", (amount, currency) => {
    expect(toMinorUnits(amount, currency)).toBeUndefined();
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an object", { amount: "5.00" }],
    ["an array", ["5.00"]],
    ["a boolean", true],
  ])("returns undefined without throwing for a %s amount", (_label, amount) => {
    expect(() => toMinorUnits(amount, "USD")).not.toThrow();
    expect(toMinorUnits(amount, "USD")).toBeUndefined();
  });

  it("returns undefined without throwing for a non-string currency", () => {
    expect(toMinorUnits("5.00", undefined)).toBeUndefined();
    expect(toMinorUnits("5.00", 840)).toBeUndefined();
  });
});

describe("ISO 4217 Table A.1 minor units", () => {
  const table = (path: string) => {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const codes = /CURRENCIES(?:: &str)? =\s*"([A-Z]+)"/.exec(source)![1]!;
    const digits = /DIGITS(?:: &str)? =\s*"([0-9]+)"/.exec(source)![1]!;
    expect(digits).toHaveLength(codes.length / 3);
    return Array.from({ length: codes.length / 3 }, (_, i): [string, number] => [
      codes.slice(i * 3, i * 3 + 3),
      Number(digits[i]),
    ]);
  };

  it("is the 165-code table shared with packages/config, post-purchase and the Rust kernel", () => {
    const config = table("../../../packages/config/src/currency.ts");
    expect(config).toHaveLength(165);
    expect([...ISO_CURRENCY_DIGITS]).toEqual(config);
    expect(table("../../../crates/convert-kernel/src/shopify_abi.rs")).toEqual(config);
    expect(table("../../shopify-post-purchase/src/shopify-runtime.ts")).toEqual(config);
    for (const [code, digits] of config) expect(toMinorUnits("1", code)).toBe(10 ** digits);
  });

  it.each([
    ["HUF", 10000],
    ["IQD", 100000],
    ["JPY", 100],
    ["USD", 10000],
    ["KWD", 100000],
  ] as const)("maps 100 %s to %s minor units in subtotal and line cost", (currencyCode, minor) => {
    expect(toMinorUnits("100", currencyCode)).toBe(minor);
    const result = readShopifyRenderRequest(
      "checkout",
      shopifyApi({
        cost: { subtotalAmount: { value: { amount: "100", currencyCode } } },
        lines: {
          value: [
            cartLine({ quantity: 1, cost: { totalAmount: { amount: "100", currencyCode } } }),
          ],
        },
      }),
    );
    expect(result?.request.subtotalCents).toBe(minor);
    expect(result?.request.cartLines?.[0]?.unitPriceCents).toBe(minor);
  });

  it("fails closed on a nonexistent currency code", () => {
    expect(ISO_CURRENCY_DIGITS.has("ZZZ")).toBe(false);
    expect(toMinorUnits("100", "ZZZ")).toBeUndefined();
    expect(
      readShopifyRenderRequest(
        "checkout",
        shopifyApi({
          cost: { subtotalAmount: { value: { amount: "100", currencyCode: "ZZZ" } } },
          lines: {
            value: [cartLine({ cost: { totalAmount: { amount: "100", currencyCode: "ZZZ" } } })],
          },
        }),
      ),
    ).toBeNull();
    expect(
      readShopifyRenderRequest(
        "checkout",
        shopifyApi({
          cost: { subtotalAmount: { value: { amount: "100", currencyCode: "USD" } } },
          lines: {
            value: [cartLine({ cost: { totalAmount: { amount: "100", currencyCode: "ZZZ" } } })],
          },
        }),
      ),
    ).toBeNull();
  });
});

describe("readShopifyRenderRequest", () => {
  it("keeps a CartLine GID with a cart query suffix", () => {
    const lineId = "gid://shopify/CartLine/0c5b7e6c-1d2e-4f3a-9b8c-7d6e5f4a3b2c?cart=abc123";
    const request = readShopifyRenderRequest(
      "checkout",
      shopifyApi({
        cost: { subtotalAmount: { value: { amount: "5.00", currencyCode: "USD" } } },
        lines: { value: [cartLine({ id: lineId })] },
      }),
    );
    expect(request?.request.cartLines?.map((l) => l.lineId)).toEqual([lineId]);
  });

  it("maps the checkout runtime into a render request", () => {
    expect(readShopifyRenderRequest("checkout", shopifyApi())).toEqual({
      apiBaseUrl,
      request: {
        tenantId,
        slot: "after_details",
        cartToken: "checkout-token",
        cartLines: [
          {
            lineId: "gid://shopify/CartLine/1",
            productId: "gid://shopify/Product/3",
            variantId: "gid://shopify/ProductVariant/7",
            quantity: 2,
            unitPriceCents: 1234,
            attributes: [{ key: "Name", value: "Ada" }],
          },
        ],
        subtotalCents: 2468,
        countryCode: "US",
        currencyCode: "USD",
      },
    });
  });

  it("reads `.current` subscribables and plain values, and JPY/KWD minor units", () => {
    const jpy = readShopifyRenderRequest(
      "checkout",
      shopifyApi({
        settings: {
          current: { tenant_id: tenantId, slot: "s" },
        },
        cost: { subtotalAmount: { current: { amount: 3000, currencyCode: "JPY" } } },
        lines: {
          current: [cartLine({ cost: { totalAmount: { amount: 3000, currencyCode: "JPY" } } })],
        },
        checkoutToken: "plain-token",
      }),
    );
    expect(jpy?.apiBaseUrl).toBe(apiBaseUrl);
    expect(jpy?.request).toMatchObject({
      subtotalCents: 3000,
      currencyCode: "JPY",
      cartToken: "plain-token",
    });
    const kwd = readShopifyRenderRequest(
      "checkout",
      shopifyApi({
        cost: { subtotalAmount: { value: { amount: "12.345", currencyCode: "KWD" } } },
        lines: {
          value: [cartLine({ cost: { totalAmount: { amount: "12.345", currencyCode: "KWD" } } })],
        },
      }),
    );
    expect(kwd?.request.subtotalCents).toBe(12345);
  });

  it("accepts an empty line list only for a zero-value cart", () => {
    const empty = readShopifyRenderRequest(
      "checkout",
      shopifyApi({
        lines: { value: [] },
        cost: { subtotalAmount: { value: { amount: "0.00", currencyCode: "USD" } } },
      }),
    );
    expect(empty?.request).toMatchObject({ cartLines: [], subtotalCents: 0 });
    for (const surface of ["checkout", "thank_you", "order_status"] as const) {
      expect(readShopifyRenderRequest(surface, shopifyApi({ lines: { value: [] } }))).toBeNull();
    }
  });

  it.each([
    ["missing lines", undefined],
    ["null lines", { value: null }],
    ["non-array lines", { value: { 0: cartLine() } }],
    ["a null line among valid ones", { value: [cartLine(), null] }],
    ["a line without an id", { value: [cartLine(), cartLine({ id: undefined })] }],
    ["a line with an empty id", { value: [cartLine(), cartLine({ id: "" })] }],
    [
      "a line without a product",
      { value: [cartLine(), cartLine({ merchandise: { id: "gid://shopify/ProductVariant/8" } })] },
    ],
    ["a line without a variant", { value: [cartLine(), cartLine({ merchandise: undefined })] }],
    ["a zero quantity line", { value: [cartLine(), cartLine({ quantity: 0 })] }],
    ["a fractional quantity line", { value: [cartLine(), cartLine({ quantity: 1.5 })] }],
    ["a line without a cost", { value: [cartLine(), cartLine({ cost: undefined })] }],
    [
      "a line with an unparseable amount",
      {
        value: [
          cartLine(),
          cartLine({ cost: { totalAmount: { amount: "1e3", currencyCode: "USD" } } }),
        ],
      },
    ],
    [
      "a line in another currency",
      {
        value: [
          cartLine(),
          cartLine({ cost: { totalAmount: { amount: "5.00", currencyCode: "EUR" } } }),
        ],
      },
    ],
    ["a whitespace-only line id", { value: [cartLine(), cartLine({ id: "   " })] }],
    ["a non-string line id", { value: [cartLine(), cartLine({ id: 2 })] }],
    [
      "a bare CartLine GID prefix",
      { value: [cartLine(), cartLine({ id: "gid://shopify/CartLine/" })] },
    ],
    [
      "a line id of another resource type",
      { value: [cartLine(), cartLine({ id: "gid://shopify/Order/2" })] },
    ],
    [
      "an empty variant id",
      {
        value: [
          cartLine(),
          cartLine({ merchandise: { id: "", product: { id: "gid://shopify/Product/4" } } }),
        ],
      },
    ],
    [
      "a whitespace-only variant id",
      {
        value: [
          cartLine(),
          cartLine({ merchandise: { id: " \t", product: { id: "gid://shopify/Product/4" } } }),
        ],
      },
    ],
    [
      "a bare ProductVariant GID prefix",
      {
        value: [
          cartLine(),
          cartLine({
            merchandise: {
              id: "gid://shopify/ProductVariant/",
              product: { id: "gid://shopify/Product/4" },
            },
          }),
        ],
      },
    ],
    [
      "an empty product id",
      {
        value: [
          cartLine(),
          cartLine({ merchandise: { id: "gid://shopify/ProductVariant/8", product: { id: "" } } }),
        ],
      },
    ],
    [
      "a whitespace-only product id",
      {
        value: [
          cartLine(),
          cartLine({
            merchandise: { id: "gid://shopify/ProductVariant/8", product: { id: "  " } },
          }),
        ],
      },
    ],
    [
      "a bare Product GID prefix",
      {
        value: [
          cartLine(),
          cartLine({
            merchandise: {
              id: "gid://shopify/ProductVariant/8",
              product: { id: "gid://shopify/Product/" },
            },
          }),
        ],
      },
    ],
    [
      "a GID with an empty segment",
      {
        value: [
          cartLine(),
          cartLine({
            merchandise: {
              id: "gid://shopify//8",
              product: { id: "gid://shopify/Product/4" },
            },
          }),
        ],
      },
    ],
    [
      "a missing amount",
      { value: [cartLine(), cartLine({ cost: { totalAmount: { currencyCode: "USD" } } })] },
    ],
    [
      "a null amount",
      {
        value: [
          cartLine(),
          cartLine({ cost: { totalAmount: { amount: null, currencyCode: "USD" } } }),
        ],
      },
    ],
    [
      "an object amount",
      {
        value: [
          cartLine(),
          cartLine({ cost: { totalAmount: { amount: { value: "5" }, currencyCode: "USD" } } }),
        ],
      },
    ],
    ["a non-object money", { value: [cartLine(), cartLine({ cost: { totalAmount: "5.00" } })] }],
  ] as const)("fails closed on every surface with %s", (_label, lines) => {
    for (const surface of ["checkout", "thank_you", "order_status"] as const) {
      expect(
        readShopifyRenderRequest(
          surface,
          shopifyApi({ lines } as unknown as Partial<ShopifyCheckoutRuntimeApi>),
        ),
      ).toBeNull();
    }
  });

  it("takes the order from orderConfirmation on thank-you and from order on order status", () => {
    expect(readShopifyRenderRequest("thank_you", shopifyApi())?.request.orderId).toBe(orderGid);
    const status = readShopifyRenderRequest(
      "order_status",
      shopifyApi({ checkoutToken: undefined }),
    );
    expect(status?.request).toMatchObject({
      orderId: "gid://shopify/Order/99",
      cartToken: "gid://shopify/Order/99",
    });
    expect(readShopifyRenderRequest("checkout", shopifyApi())?.request.orderId).toBeUndefined();
  });

  it.each([
    ["no settings", { settings: undefined }],
    ["a blank tenant", { settings: { value: { tenant_id: " ", slot: "s" } } }],
    ["no slot", { settings: { value: { tenant_id: tenantId } } }],
    ["no subtotal", { cost: {} }],
    ["no country", { localization: { currency: { value: { isoCode: "USD" } } } }],
    ["no checkout token", { checkoutToken: { value: undefined } }],
    [
      "a bad amount",
      { cost: { subtotalAmount: { value: { amount: "1e3", currencyCode: "USD" } } } },
    ],
    ["a missing subtotal amount", { cost: { subtotalAmount: { value: { currencyCode: "USD" } } } }],
    [
      "a null subtotal amount",
      { cost: { subtotalAmount: { value: { amount: null, currencyCode: "USD" } } } },
    ],
    [
      "an object subtotal amount",
      { cost: { subtotalAmount: { value: { amount: {}, currencyCode: "USD" } } } },
    ],
  ] as const)("fails closed with %s", (_label, overrides) => {
    expect(
      readShopifyRenderRequest(
        "checkout",
        shopifyApi(overrides as Partial<ShopifyCheckoutRuntimeApi>),
      ),
    ).toBeNull();
  });

  it("canonicalizes the Thank-You OrderIdentity GID to the Order GID", () => {
    const api = shopifyApi({
      orderConfirmation: { value: { order: { id: "gid://shopify/OrderIdentity/12" } } },
      checkoutToken: undefined,
    });
    expect(readShopifyRenderRequest("thank_you", api)?.request).toMatchObject({
      orderId: orderGid,
      cartToken: orderGid,
    });
    expect(
      readShopifyRenderRequest(
        "order_status",
        shopifyApi({ order: { value: { id: "gid://shopify/OrderIdentity/99" } } }),
      )?.request.orderId,
    ).toBe("gid://shopify/Order/99");
    const twentyOne = "1".repeat(21);
    for (const type of ["OrderIdentity", "Order"]) {
      for (const suffix of ["012", "12?x=1", "12\n", "12/", "0", twentyOne, ""]) {
        const id = `gid://shopify/${type}/${suffix}`;
        const thankYou = shopifyApi({ orderConfirmation: { value: { order: { id } } } });
        expect(readShopifyRenderRequest("thank_you", thankYou), JSON.stringify(id)).toBeNull();
        const status = shopifyApi({ order: { value: { id } } });
        expect(readShopifyRenderRequest("order_status", status), JSON.stringify(id)).toBeNull();
      }
    }
    for (const id of [
      "gid://shopify/Customer/12",
      "gid://archway/Order/12",
      "12",
      " gid://shopify/Order/12",
    ]) {
      const bad = shopifyApi({ orderConfirmation: { value: { order: { id } } } });
      expect(readShopifyRenderRequest("thank_you", bad), id).toBeNull();
    }
    expect(
      readShopifyRenderRequest(
        "thank_you",
        shopifyApi({
          orderConfirmation: { value: { order: { id: `gid://shopify/Order/${"9".repeat(20)}` } } },
        }),
      )?.request.orderId,
    ).toBe(`gid://shopify/Order/${"9".repeat(20)}`);
  });

  it("omits an absent country after checkout but fails closed on a malformed one", () => {
    const noCountry = { localization: { currency: { value: { isoCode: "USD" } } } };
    for (const surface of ["thank_you", "order_status"] as const) {
      const request = readShopifyRenderRequest(surface, shopifyApi(noCountry))?.request;
      expect(request).toBeDefined();
      expect(request).not.toHaveProperty("countryCode");
      for (const bad of ["us", "USA", "", 1]) {
        const malformed = shopifyApi({
          localization: { country: { value: { isoCode: bad as string } } },
        });
        expect(readShopifyRenderRequest(surface, malformed), String(bad)).toBeNull();
        const shipping = shopifyApi({
          ...noCountry,
          shippingAddress: { value: { countryCode: bad as string } },
        });
        expect(readShopifyRenderRequest(surface, shipping), String(bad)).toBeNull();
      }
    }
    expect(readShopifyRenderRequest("checkout", shopifyApi(noCountry))).toBeNull();
  });

  it("falls back to the shipping address country", () => {
    for (const surface of ["checkout", "thank_you", "order_status"] as const) {
      const api = shopifyApi({
        localization: { currency: { value: { isoCode: "USD" } } },
        shippingAddress: { value: { countryCode: "CA" } },
      });
      expect(readShopifyRenderRequest(surface, api)?.request.countryCode).toBe("CA");
    }
    const both = shopifyApi({ shippingAddress: { value: { countryCode: "CA" } } });
    expect(readShopifyRenderRequest("thank_you", both)?.request.countryCode).toBe("US");
  });

  it.each(["OrderLineItem", "LineItem"])("accepts %s line GIDs only after checkout", (type) => {
    const lines = { value: [cartLine({ id: `gid://shopify/${type}/2` })] };
    const cost = { subtotalAmount: { value: { amount: "5.00", currencyCode: "USD" } } };
    for (const surface of ["thank_you", "order_status"] as const) {
      expect(
        readShopifyRenderRequest(surface, shopifyApi({ lines, cost }))?.request.cartLines,
      ).toEqual([
        {
          lineId: `gid://shopify/${type}/2`,
          productId: "gid://shopify/Product/4",
          variantId: "gid://shopify/ProductVariant/8",
          quantity: 1,
          unitPriceCents: 500,
        },
      ]);
    }
    expect(readShopifyRenderRequest("checkout", shopifyApi({ lines, cost }))).toBeNull();
  });

  it("derives the order-status subtotal from line totals when cost has not hydrated", () => {
    const lines = {
      value: [
        cartLine({ id: "gid://shopify/LineItem/1" }),
        cartLine({
          id: "gid://shopify/OrderLineItem/2",
          quantity: 3,
          cost: { totalAmount: { amount: "10.01", currencyCode: "USD" } },
        }),
      ],
    };
    const request = readShopifyRenderRequest("order_status", shopifyApi({ lines, cost: {} }));
    expect(request?.request).toMatchObject({ subtotalCents: 1501, currencyCode: "USD" });
    const noCost = readShopifyRenderRequest(
      "order_status",
      shopifyApi({
        lines,
        cost: undefined,
        localization: undefined,
      } as unknown as Partial<ShopifyCheckoutRuntimeApi>),
    );
    expect(noCost?.request).toMatchObject({ subtotalCents: 1501, currencyCode: "USD" });
    expect(noCost?.request).not.toHaveProperty("countryCode");

    for (const surface of ["checkout", "thank_you"] as const) {
      expect(readShopifyRenderRequest(surface, shopifyApi({ lines, cost: {} }))).toBeNull();
    }
    const fail = (overrides: Record<string, unknown>) =>
      expect(
        readShopifyRenderRequest(
          "order_status",
          shopifyApi({ cost: {}, ...overrides } as Partial<ShopifyCheckoutRuntimeApi>),
        ),
      ).toBeNull();
    fail({ lines: { value: [] } });
    fail({ lines: undefined });
    fail({
      localization: undefined,
      lines: {
        value: [
          cartLine(),
          cartLine({ cost: { totalAmount: { amount: "5.00", currencyCode: "EUR" } } }),
        ],
      },
    });
    fail({
      localization: undefined,
      lines: { value: [cartLine({ cost: { totalAmount: { amount: "5", currencyCode: "ZZZ" } } })] },
    });
    fail({
      localization: undefined,
      lines: {
        value: [
          cartLine({ cost: { totalAmount: { amount: "90071992547409.91", currencyCode: "USD" } } }),
          cartLine({ cost: { totalAmount: { amount: "90071992547409.91", currencyCode: "USD" } } }),
        ],
      },
    });
  });

  it("fails closed on thank-you without an order", () => {
    expect(
      readShopifyRenderRequest(
        "thank_you",
        shopifyApi({ orderConfirmation: { value: undefined } }),
      ),
    ).toBeNull();
  });
});

const callout: CheckoutBlock = {
  type: "callout_banner",
  blockKey: "trust",
  title: "Shipping",
  body: "Free delivery",
  tone: "neutral",
};
const upsell: CheckoutBlock = {
  type: "upsell_offer",
  blockKey: "addon",
  heading: "Add a bag?",
  ctaLabel: "Add",
  offers: [
    {
      variantId: "gid://shopify/ProductVariant/50",
      title: "Bag <b>",
      priceCents: 1500,
      currencyCode: "JPY",
      badge: "New",
      customAttributes: [{ key: "size", value: "small" }],
    },
  ],
};
const survey = (
  extra: Partial<Extract<CheckoutBlock, { type: "survey_card" }>> = {},
): CheckoutBlock => ({
  type: "survey_card",
  blockKey: "question",
  surveyKey: "source",
  prompt: "How did you find us?",
  options: [
    { key: "social", label: "Social" },
    { key: "friend", label: "Friend" },
  ],
  allowOther: false,
  ...extra,
});

async function mounted(blocks: CheckoutBlock[], submitAnswer?: unknown) {
  const { fetch, requests } = serverFetch(blocks, submitAnswer);
  const api = shopifyApi();
  const doc = fakeDocument();
  const controller = await runThankYouExtension({ shopify: api, document: doc, fetch });
  if (!controller) throw new Error("not mounted");
  return { doc, root: doc.body, api, controller, requests };
}

describe("build-time API origin (ARCHWAY_CONVERT_API_BASE_URL)", () => {
  const attacker = "https://attacker.example.net";

  it("sends every request to the build-time origin and ignores a merchant api_base_url setting", async () => {
    const { fetch } = serverFetch([survey()]);
    const doc = fakeDocument();
    const api = shopifyApi({
      settings: { value: { api_base_url: attacker, tenant_id: tenantId, slot: "after_details" } },
    });
    expect(readShopifyRenderRequest("thank_you", api)?.apiBaseUrl).toBe(apiBaseUrl);
    const controller = await runThankYouExtension({ shopify: api, document: doc, fetch });
    await controller!.submit("question", { selectedOptionKey: "social" });
    await flush();
    const urls = fetch.mock.calls.map((call) => String(call[0]));
    expect(urls).toHaveLength(3);
    for (const url of urls) expect(new URL(url).origin).toBe(apiBaseUrl);
  });

  it("renders nothing and sends nothing without a build-time origin", async () => {
    vi.stubEnv("ARCHWAY_CONVERT_API_BASE_URL", undefined);
    const api = shopifyApi({
      settings: { value: { api_base_url: apiBaseUrl, tenant_id: tenantId, slot: "after_details" } },
    });
    expect(readShopifyRenderRequest("checkout", api)).toBeNull();
    const doc = fakeDocument();
    doc.body.appendChild(new FakeElement("s-text"));
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(await runCheckoutExtension({ shopify: api, document: doc, fetch })).toBeUndefined();
    expect(doc.body.children).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["https://API.Example.com:443/v1/?q#h", "https://api.example.com"],
    ["https://api.example.com:8443/base", "https://api.example.com:8443"],
  ])("normalizes the build-time origin %s to %s", (raw, origin) => {
    expect(readShopifyRenderRequest("checkout", shopifyApi(), raw)?.apiBaseUrl).toBe(origin);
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
  ])("refuses the build-time origin %s", (raw) => {
    expect(readShopifyRenderRequest("checkout", shopifyApi(), raw)).toBeNull();
  });

  it("returns undefined where process does not exist, as in Shopify's worker", () => {
    vi.stubGlobal("process", undefined);
    let value: string | undefined = "unset";
    try {
      value = readBuildTimeApiBaseUrl();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(value).toBeUndefined();
  });

  it("keeps the exact member chain esbuild's define replaces", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../src/shopify-runtime.ts"), "utf8");
    expect(source).toMatch(/[^?.\w]process\.env\.ARCHWAY_CONVERT_API_BASE_URL[^!?\w]/);
    expect(source).not.toMatch(
      /process\?\.|env\?\.ARCHWAY|ARCHWAY_CONVERT_API_BASE_URL!|api_base_url/,
    );
  });

  it("keeps the origin check byte-identical in both Shopify extensions", () => {
    const copy = (dir: string) =>
      readFileSync(resolve(import.meta.dirname, "../..", dir, "src/api-origin.ts"), "utf8");
    expect(copy("shopify-checkout-ui")).toBe(copy("shopify-post-purchase"));
  });
});

describe("tenant_id and slot settings", () => {
  it.each([
    ["a non-UUID tenant", { tenant_id: "tenant", slot: "after_details" }],
    ["a short UUID tenant", { tenant_id: tenantId.slice(0, -1), slot: "after_details" }],
    ["a braced UUID tenant", { tenant_id: `{${tenantId}}`, slot: "after_details" }],
    ["a header-injecting tenant", { tenant_id: tenantId + "\r\nX-Evil: 1", slot: "after_details" }],
    ["a numeric tenant", { tenant_id: 1, slot: "after_details" }],
    ["an uppercase slot", { tenant_id: tenantId, slot: "After_details" }],
    ["a slot with spaces", { tenant_id: tenantId, slot: "after details" }],
    ["a path slot", { tenant_id: tenantId, slot: "../after_details" }],
    ["a slot starting with a dash", { tenant_id: tenantId, slot: "-after" }],
    ["a 129-character slot", { tenant_id: tenantId, slot: "a".repeat(129) }],
    ["a header-injecting slot", { tenant_id: tenantId, slot: "s\r\nX-Evil: 1" }],
  ])("renders nothing and sends nothing with %s", async (_label, settings) => {
    const api = shopifyApi({ settings: { value: settings } });
    expect(readShopifyRenderRequest("checkout", api)).toBeNull();
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(
      await runCheckoutExtension({ shopify: api, document: fakeDocument(), fetch }),
    ).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts an uppercase UUID, a 128-character slot and surrounding whitespace", () => {
    const upper = tenantId.toUpperCase();
    const slot = "a".repeat(128);
    const api = shopifyApi({ settings: { value: { tenant_id: ` ${upper} `, slot: ` ${slot} ` } } });
    expect(readShopifyRenderRequest("checkout", api)?.request).toMatchObject({
      tenantId: upper,
      slot,
    });
  });
});

describe("renderBlocksToPolarisRoot", () => {
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])(
    "renders a banner with the inherited Object key %s as the auto tone",
    (tone) => {
      const doc = fakeDocument();
      const controller = {
        view: { kind: "blocks", blocks: [{ ...callout, tone }] },
      } as unknown as CheckoutController;
      renderBlocksToPolarisRoot(doc, doc.body, controller);
      expect(doc.body.all("s-banner")[0]!.attributes.get("tone")).toBe("auto");
    },
  );

  it("renders banners and offers with Polaris components and text-only content", async () => {
    const { root } = await mounted([callout, upsell]);
    const [stack] = root.children;
    expect(stack?.tag).toBe("s-stack");
    const banner = root.all("s-banner")[0]!;
    expect(Object.fromEntries(banner.attributes)).toEqual({ heading: "Shipping", tone: "auto" });
    expect(banner.text()).toContain("Free delivery");
    expect(root.all("s-divider")).toHaveLength(1);
    expect(root.all("s-heading")[0]!.textContent).toBe("Add a bag?");
    // Markup in data stays text.
    expect(root.all("s-text").some((t) => t.textContent === "Bag <b>")).toBe(true);
    expect(root.text()).toMatch(/Catalog price.*1,500/);
    expect(root.text()).toContain("New");
  });

  it("shows no price for an offer in a nonexistent currency", async () => {
    const offer = (upsell as Extract<CheckoutBlock, { type: "upsell_offer" }>).offers[0]!;
    const { root } = await mounted([
      { ...upsell, offers: [{ ...offer, priceCents: 1500, currencyCode: "ZZZ" }] },
    ] as CheckoutBlock[]);
    expect(root.text()).not.toMatch(/1,?500|ZZZ/);
    expect(root.all("s-text").every((t) => t.textContent !== "")).toBe(true);
  });

  it("accepts an offer through applyCartLinesChange and re-renders", async () => {
    const { root, api, requests } = await mounted([upsell]);
    root.button("Add").click();
    expect(root.button("Adding…").attributes.has("disabled")).toBe(true);
    expect(root.button("No thanks").attributes.has("disabled")).toBe(true);
    expect(root.text()).toContain("Bag <b>");
    expect(root.text()).toContain("Catalog price");
    await flush();
    await flush();
    expect(api.applyCartLinesChange).toHaveBeenCalledWith({
      type: "addCartLine",
      merchandiseId: "gid://shopify/ProductVariant/50",
      quantity: 1,
      attributes: [{ key: "size", value: "small" }],
    });
    expect(root.children).toHaveLength(0);
    expect(requests.some((r) => r.path === "/v1/checkout-blocks/event")).toBe(true);
  });

  it("dismisses a banner and declines an offer", async () => {
    const { root } = await mounted([callout, upsell]);
    root.button("Dismiss").click();
    expect(root.all("s-banner")).toHaveLength(0);
    root.button("No thanks").click();
    expect(root.children).toHaveLength(0);
  });

  it("submits the reserved other option with its text, then clarifies and shows the incentive", async () => {
    const followUp = {
      parentOptionKey: "social",
      prompt: "Which network?",
      options: [{ key: "video", label: "Video" }],
      allowFreeText: true,
    };
    const { root, requests } = await mounted(
      [survey({ allowOther: true, otherLabel: "Something else" })],
      {
        status: "recorded",
        metafield: "written",
        followUp,
        incentive: { couponCode: "THANKS10", label: "10% off next time" },
      },
    );
    const list = root.all("s-choice-list")[0]!;
    expect(list.all("s-choice").map((c) => c.attributes.get("value"))).toEqual([
      "social",
      "friend",
      "other",
    ]);
    expect(list.all("s-choice")[2]!.textContent).toBe("Something else");
    // Nothing selected: submit does nothing.
    root.button("Submit").click();
    expect(requests.filter((r) => r.path === "/v1/surveys/submit")).toHaveLength(0);
    list.values = ["other"];
    root.all("s-text-field")[0]!.value = " via a reel ";
    root.button("Submit").click();
    await flush();
    await flush();
    expect(requests.find((r) => r.path === "/v1/surveys/submit")?.body).toMatchObject({
      selectedOptionKey: "other",
      otherText: "via a reel",
      orderId: orderGid,
    });
    expect(root.all("s-heading")[0]!.textContent).toBe("Which network?");
    root.all("s-choice-list")[0]!.values = ["video"];
    root.all("s-text-field")[0]!.value = "shorts";
    root.button("Submit").click();
    await flush();
    await flush();
    expect(requests.find((r) => r.path === "/v1/surveys/clarify")?.body).toMatchObject({
      selectedOptionKey: "video",
      freeText: "shorts",
    });
    const banner = root.all("s-banner")[0]!;
    expect(banner.attributes.get("tone")).toBe("success");
    expect(banner.text()).toContain("THANKS10");
  });

  it.each([
    [
      "multi_response",
      { questionType: "multi_response", maxSelections: 2 },
      (root: FakeElement): void => {
        root.all("s-choice-list")[0]!.values = ["friend", "social"];
      },
      { selectedOptionKeys: ["friend", "social"] },
    ],
    [
      "nps",
      { questionType: "nps" },
      (root: FakeElement): void => {
        root.all("s-choice-list")[0]!.value = "9";
      },
      { npsScore: 9 },
    ],
    [
      "open_ended",
      { questionType: "open_ended" },
      (root: FakeElement): void => {
        root.all("s-text-field")[0]!.value = "A friend";
      },
      { freeText: "A friend" },
    ],
    [
      "date",
      { questionType: "date" },
      (root: FakeElement): void => {
        root.all("s-text-field")[0]!.value = "2026-12-01";
      },
      { dateAnswer: "2026-12-01" },
    ],
  ] as const)("submits a %s answer", async (_label, extra, answer, expected) => {
    const { root, requests } = await mounted([survey(extra as never)]);
    if (_label === "nps") expect(root.all("s-choice")).toHaveLength(11);
    answer(root);
    root.button("Submit").click();
    await flush();
    await flush();
    expect(requests.find((r) => r.path === "/v1/surveys/submit")?.body).toMatchObject(expected);
  });

  it("clears the previous render and never touches innerHTML", async () => {
    const doc = fakeDocument();
    const client = {
      renderBlock: async () => ({
        contract: "CHECKOUTBLOCKS1",
        tenantId,
        slot: "s",
        failOpen: false,
        blocks: [callout],
      }),
    } as unknown as CheckoutClient;
    const controller = await mountThankYou({
      client,
      request: {
        tenantId,
        slot: "s",
        cartToken: "c",
        cartLines: [],
        subtotalCents: 0,
        countryCode: "US",
        currencyCode: "USD",
      },
    });
    renderBlocksToPolarisRoot(doc, doc.body, controller);
    renderBlocksToPolarisRoot(doc, doc.body, controller);
    expect(doc.body.children).toHaveLength(1);
    const source = readFileSync(resolve(import.meta.dirname, "../src/shopify-runtime.ts"), "utf8");
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|eval\(/);
    expect(source).not.toMatch(/from "node:|X-Archway-Signature/);
  });
});

describe("checkout UI hardening", () => {
  const submits = <T extends { path: string }>(requests: T[]) =>
    requests.filter((r) => r.path === "/v1/surveys/submit");
  const errorText = (root: FakeElement) =>
    root
      .all("s-text")
      .filter((t) => t.attributes.get("tone") === "critical")
      .map((t) => t.textContent);

  async function mountedWith(
    blocks: CheckoutBlock[],
    overrides: {
      [K in keyof ShopifyCheckoutRuntimeApi]?: ShopifyCheckoutRuntimeApi[K] | undefined;
    },
    run = runCheckoutExtension,
  ) {
    const { fetch, requests } = serverFetch(blocks);
    const api = shopifyApi(overrides as Partial<ShopifyCheckoutRuntimeApi>);
    const doc = fakeDocument();
    const controller = await run({ shopify: api, document: doc, fetch });
    return { root: doc.body, api, controller, requests };
  }

  it("hides upsells when Shopify's cart instructions forbid adding or there is no cart mutation API", async () => {
    const denied = await mountedWith([upsell, callout], {
      instructions: { value: { lines: { canAddCartLine: false, canUpdateCartLine: true } } },
    });
    expect(denied.root.text()).not.toContain("Add a bag?");
    expect(denied.root.all("s-banner")).toHaveLength(1);
    const allowed = await mountedWith([upsell], {
      instructions: { value: { lines: { canAddCartLine: true, canUpdateCartLine: false } } },
    });
    expect(allowed.root.text()).toContain("Add a bag?");
    const noApi = await mountedWith([upsell], { applyCartLinesChange: undefined });
    expect(noApi.root.children).toHaveLength(0);
  });

  it("hides upgrades when Shopify's cart instructions forbid updating lines", async () => {
    const upgrade = {
      ...upsell,
      offers: [
        {
          variantId: "gid://shopify/ProductVariant/70",
          upgradeFromVariantId: "gid://shopify/ProductVariant/7",
          customAttributes: [],
        },
      ],
    } as CheckoutBlock;
    const denied = await mountedWith([upgrade], {
      instructions: { value: { lines: { canUpdateCartLine: false } } },
    });
    expect(denied.root.children).toHaveLength(0);
  });

  it("upgrades against the live Shopify cart line and its current attributes", async () => {
    const upgrade = {
      ...upsell,
      offers: [
        {
          variantId: "gid://shopify/ProductVariant/70",
          upgradeFromVariantId: "gid://shopify/ProductVariant/7",
          customAttributes: [{ key: "size", value: "large" }],
        },
      ],
    } as CheckoutBlock;
    const lines = {
      value: [
        cartLine({
          id: "gid://shopify/CartLine/1",
          quantity: 2,
          merchandise: {
            id: "gid://shopify/ProductVariant/7",
            product: { id: "gid://shopify/Product/3" },
          },
          cost: { totalAmount: { amount: "24.68", currencyCode: "USD" } },
          attributes: [{ key: "Name", value: "Ada" }],
        }),
      ],
    };
    const { root, api } = await mountedWith([upgrade], { lines });
    // The buyer edits the line after mount: Shopify gives it a new id and an engraving.
    lines.value = [
      cartLine({
        id: "gid://shopify/CartLine/9",
        quantity: 2,
        merchandise: {
          id: "gid://shopify/ProductVariant/7",
          product: { id: "gid://shopify/Product/3" },
        },
        cost: { totalAmount: { amount: "24.68", currencyCode: "USD" } },
        attributes: [
          { key: "Name", value: "Ada" },
          { key: "engraving", value: "AL" },
        ],
      }),
    ];
    root.button("Add").click();
    await flush();
    await flush();
    expect(api.applyCartLinesChange).toHaveBeenCalledExactlyOnceWith({
      type: "updateCartLine",
      id: "gid://shopify/CartLine/9",
      merchandiseId: "gid://shopify/ProductVariant/70",
      attributes: [
        { key: "Name", value: "Ada" },
        { key: "engraving", value: "AL" },
        { key: "size", value: "large" },
      ],
    });
  });

  it("carries Thank-You first-order status as a customer order count", () => {
    const read = (isFirstOrder: unknown, surface: "thank_you" | "order_status" = "thank_you") =>
      readShopifyRenderRequest(
        surface,
        shopifyApi({
          orderConfirmation: { value: { order: { id: orderGid }, isFirstOrder } as never },
        }),
      )?.request.customer;
    expect(read(true)).toEqual({ orderCount: 1 });
    expect(read(false)).toEqual({ orderCount: 2 });
    expect(read(undefined)).toBeUndefined();
    expect(read("false")).toBeUndefined();
    expect(read(false, "order_status")).toBeUndefined();
  });

  it("requires write-in text only for the reserved other option, within 280 code points", async () => {
    const { root, requests } = await mounted([
      survey({ questionType: "multi_response", allowOther: true }),
    ]);
    const list = root.all("s-choice-list")[0]!;
    expect(list.all("s-choice").map((c) => c.attributes.get("value"))).toEqual([
      "social",
      "friend",
      "other",
    ]);
    expect(list.all("s-choice")[2]!.textContent).toBe("Other");
    const writeIn: RuntimeElement = root.all("s-text-field")[0]!;
    expect(writeIn.hidden).toBe(true);
    list.values = ["friend", "other"];
    for (const change of list.listeners.get("change") ?? []) change({});
    expect(writeIn.hidden).toBe(false);
    root.button("Submit").click();
    expect(submits(requests)).toHaveLength(0);
    expect(errorText(root)).toEqual(["Enter your answer for Other."]);
    expect(root.all("s-choice-list")).toHaveLength(1);
    root.all("s-text-field")[0]!.value = "😀".repeat(281);
    root.button("Submit").click();
    expect(submits(requests)).toHaveLength(0);
    expect(errorText(root)).toEqual(["Keep your answer to 280 characters or fewer."]);
    // The buyer's selections and text survive the error re-render.
    expect(root.all("s-choice-list")[0]!.values).toEqual(["friend", "other"]);
    expect(root.all("s-text-field")[0]!.value).toBe("😀".repeat(281));
    root.all("s-text-field")[0]!.value = "😀".repeat(280);
    root.button("Submit").click();
    await flush();
    await flush();
    expect(submits(requests)[0]?.body).toMatchObject({
      selectedOptionKeys: ["friend", "other"],
      otherText: "😀".repeat(280),
    });
  });

  it("omits write-in text unless other is selected and never duplicates a server other option", async () => {
    const { root, requests } = await mounted([
      survey({
        allowOther: true,
        options: [
          { key: "social", label: "Social" },
          { key: "other", label: "Elsewhere" },
        ],
      }),
    ]);
    const list = root.all("s-choice-list")[0]!;
    expect(list.all("s-choice").map((c) => c.attributes.get("value"))).toEqual(["social", "other"]);
    list.values = ["social"];
    root.all("s-text-field")[0]!.value = "leftover";
    root.button("Submit").click();
    await flush();
    await flush();
    expect(submits(requests)[0]?.body).toMatchObject({ selectedOptionKey: "social" });
    expect(submits(requests)[0]?.body).not.toHaveProperty("otherText");
  });

  it("keeps a half-finished survey answer when a sibling block is dismissed", async () => {
    const { root } = await mounted([
      callout,
      survey({ questionType: "multi_response", allowOther: true }),
    ]);
    root.all("s-choice-list")[0]!.values = ["social", "other"];
    root.all("s-text-field")[0]!.value = "a podc";
    root.button("Dismiss").click();
    await flush();
    expect(root.all("s-banner")).toHaveLength(0);
    const list = root.all("s-choice-list")[0]!;
    expect(list.values).toEqual(["social", "other"]);
    expect(list.all("s-choice").map((c) => c.attributes.has("selected"))).toEqual([
      true,
      false,
      true,
    ]);
    expect(root.all("s-text-field")[0]!.value).toBe("a podc");
  });

  it("keeps drafts per block and drops them once the block is submitted or leaves view", async () => {
    const drafts = new Map();
    const doc = fakeDocument();
    const blocks: unknown[] = [
      survey({ questionType: "open_ended" }),
      { ...survey({ questionType: "date" }), blockKey: "when" },
    ];
    const controller = {
      get view() {
        return blocks.length ? { kind: "blocks", blocks } : { kind: "empty" };
      },
      // Like the real controller, submitting takes the survey out of view synchronously.
      submit: vi.fn(async () => {
        blocks.splice(0);
      }),
    } as unknown as CheckoutController;
    renderBlocksToPolarisRoot(doc, doc.body, controller, drafts);
    doc.body.all("s-text-field")[0]!.value = "draft one";
    doc.body.all("s-text-field")[1]!.value = "2026-";
    renderBlocksToPolarisRoot(doc, doc.body, controller, drafts);
    expect(doc.body.all("s-text-field")[0]!.value).toBe("draft one");
    expect(doc.body.all("s-text-field")[1]!.value).toBe("2026-");
    blocks.splice(1, 1);
    renderBlocksToPolarisRoot(doc, doc.body, controller, drafts);
    expect([...drafts.keys()]).toEqual(["question"]);
    doc.body.button("Submit").click();
    expect(controller.submit).toHaveBeenCalledWith("question", { freeText: "draft one" });
    expect(drafts.has("question")).toBe(false);
  });

  it("enforces maxSelections with an inline error and keeps every selection", async () => {
    const { root, requests } = await mounted([
      survey({ questionType: "multi_response", maxSelections: 1 }),
    ]);
    expect(root.all("s-text").some((n) => n.textContent === "Choose up to 1.")).toBe(true);
    root.all("s-choice-list")[0]!.values = ["friend", "social"];
    root.button("Submit").click();
    expect(submits(requests)).toHaveLength(0);
    expect(errorText(root)).toEqual(["Select at most 1 option."]);
    expect(root.all("s-choice-list")[0]!.values).toEqual(["friend", "social"]);
    root.all("s-choice-list")[0]!.values = ["friend"];
    root.button("Submit").click();
    expect(root.button("Submitting…").attributes.has("disabled")).toBe(true);
    expect(root.all("s-choice-list")[0]!.values).toEqual(["friend"]);
    await flush();
    expect(submits(requests)[0]?.body).toMatchObject({ selectedOptionKeys: ["friend"] });
  });

  it("pluralizes the maxSelections error", async () => {
    const { root } = await mounted([
      survey({
        questionType: "multi_response",
        maxSelections: 2,
        options: [
          { key: "a", label: "A" },
          { key: "b", label: "B" },
          { key: "c", label: "C" },
        ],
      }),
    ]);
    root.all("s-choice-list")[0]!.values = ["a", "b", "c"];
    root.button("Submit").click();
    expect(errorText(root)).toEqual(["Select at most 2 options."]);
  });

  it.each(["2026-02-30", "2026-13-01", "2026-2-3", "26-02-03", "2026-02-03T00:00", "2025-02-29"])(
    "rejects the date %s inline without submitting",
    async (value) => {
      const { root, requests } = await mounted([survey({ questionType: "date" })]);
      root.all("s-text-field")[0]!.value = value;
      root.button("Submit").click();
      expect(submits(requests)).toHaveLength(0);
      expect(errorText(root)).toEqual(["Enter a real date as YYYY-MM-DD."]);
      expect(root.all("s-text-field")[0]!.value).toBe(value);
    },
  );

  it.each(["2024-02-29", "2000-02-29", "2026-12-31"])("accepts the date %s", async (value) => {
    const { root, requests } = await mounted([survey({ questionType: "date" })]);
    root.all("s-text-field")[0]!.value = value;
    root.button("Submit").click();
    await flush();
    await flush();
    expect(submits(requests)[0]?.body).toMatchObject({ dateAnswer: value });
  });

  it("limits open-ended answers to 280 code points inline", async () => {
    const { root, requests } = await mounted([survey({ questionType: "open_ended" })]);
    root.all("s-text-field")[0]!.value = "x".repeat(281);
    root.button("Submit").click();
    expect(submits(requests)).toHaveLength(0);
    expect(errorText(root)).toEqual(["Keep your answer to 280 characters or fewer."]);
    root.all("s-text-field")[0]!.value = "😀".repeat(280);
    root.button("Submit").click();
    await flush();
    await flush();
    expect(submits(requests)[0]?.body).toMatchObject({ freeText: "😀".repeat(280) });
  });
});

describe("runShopifyCheckoutExtension", () => {
  it("wires the three entry modules to the runtime", async () => {
    expect(checkoutEntry).toBe(runCheckoutExtension);
    expect(thankYouEntry).toBe(runThankYouExtension);
    expect(orderStatusEntry).toBe(runOrderStatusExtension);
  });

  it.each([
    ["checkout", runCheckoutExtension, undefined],
    ["thank_you", runThankYouExtension, orderGid],
    ["order_status", runOrderStatusExtension, "gid://shopify/Order/99"],
  ] as const)("renders %s through a session-token request", async (_surface, run, orderId) => {
    const { fetch, requests } = serverFetch([callout]);
    const doc = fakeDocument();
    const api = shopifyApi();
    await run({ shopify: api, document: doc, fetch });
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer header.payload.signature");
    expect(requests[0]!.body["orderId"]).toBe(orderId);
    expect(doc.body.all("s-banner")).toHaveLength(1);
  });

  it("sends the canonical Order GID on Thank-You render, impression and submit", async () => {
    const { fetch, requests } = serverFetch([survey()], {
      status: "recorded",
      metafield: "written",
      orderId: orderGid,
    });
    const doc = fakeDocument();
    const api = shopifyApi({
      orderConfirmation: { value: { order: { id: "gid://shopify/OrderIdentity/12" } } },
    });
    const controller = await runThankYouExtension({ shopify: api, document: doc, fetch });
    await controller!.submit("question", { selectedOptionKey: "social" });
    await flush();
    expect(requests.map((r) => [r.path, r.body["orderId"]])).toEqual([
      ["/v1/checkout-blocks/render", orderGid],
      ["/v1/surveys/impression", orderGid],
      ["/v1/surveys/submit", orderGid],
    ]);
  });

  it("falls back to the global shopify and document objects", async () => {
    const { fetch } = serverFetch([callout]);
    const doc = fakeDocument();
    vi.stubGlobal("shopify", shopifyApi());
    vi.stubGlobal("document", doc);
    try {
      await runCheckoutExtension({ fetch });
      expect(doc.body.all("s-banner")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears the root and resolves undefined when the sessionToken getter throws", async () => {
    const doc = fakeDocument();
    doc.body.appendChild(new FakeElement("s-text"));
    const api = shopifyApi();
    Object.defineProperty(api, "sessionToken", {
      get() {
        throw new Error("sessionToken unavailable");
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      runCheckoutExtension({ shopify: api, document: doc, fetch }),
    ).resolves.toBeUndefined();
    expect(doc.body.children).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("renders nothing when settings, the session token or the API fail", async () => {
    const stale = fakeDocument();
    stale.body.appendChild(new FakeElement("s-text"));
    expect(
      await runCheckoutExtension({
        shopify: shopifyApi({ settings: { value: {} } }),
        document: stale,
      }),
    ).toBeUndefined();
    expect(stale.body.children).toHaveLength(0);

    const failing = fakeDocument();
    const broken = shopifyApi({
      sessionToken: { get: async () => Promise.reject(new Error("no token")) },
    });
    const controller = await runCheckoutExtension({
      shopify: broken,
      document: failing,
      fetch: vi.fn(),
    });
    expect(controller?.view).toEqual({ kind: "empty" });
    expect(failing.body.children).toHaveLength(0);

    const down = fakeDocument();
    await runCheckoutExtension({
      shopify: shopifyApi(),
      document: down,
      fetch: vi.fn(async () => new Response("", { status: 500 })),
    });
    expect(down.body.children).toHaveLength(0);
    expect(await runCheckoutExtension({ shopify: undefined, document: undefined })).toBeUndefined();
  });
});

/** A subscribable signal that starts at `initial` and notifies listeners on `set`. */
function signal<T>(initial: T) {
  const listeners = new Set<(value: T) => void>();
  const unsubscribe = vi.fn();
  const source = {
    value: initial,
    subscribe: vi.fn((listener: (value: T) => void) => {
      listeners.add(listener);
      return () => {
        unsubscribe();
        listeners.delete(listener);
      };
    }),
    set(value: T) {
      source.value = value;
      for (const listener of listeners) listener(value);
    },
    unsubscribe,
    get listeners() {
      return listeners.size;
    },
  };
  return source;
}

describe("runShopifyCheckoutExtension signal hydration", () => {
  it("mounts once when order-status signals hydrate after the initial read", async () => {
    const { fetch, requests } = serverFetch([callout]);
    const doc = fakeDocument();
    doc.body.appendChild(new FakeElement("s-text"));
    const order = signal<{ id: string } | undefined>(undefined);
    const lines = signal<readonly ShopifyCartLine[] | undefined>(undefined);
    const settings = signal<Record<string, unknown> | undefined>(undefined);
    const api = shopifyApi({
      order,
      lines,
      settings,
      cost: {},
      localization: undefined,
      checkoutToken: undefined,
    } as unknown as Partial<ShopifyCheckoutRuntimeApi>);

    expect(await runOrderStatusExtension({ shopify: api, document: doc, fetch })).toBeUndefined();
    expect(doc.body.children).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();

    settings.set({ tenant_id: tenantId, slot: "after_details" });
    order.set({ id: "gid://shopify/Order/99" });
    await flush();
    expect(fetch).not.toHaveBeenCalled();
    expect(order.unsubscribe).not.toHaveBeenCalled();

    lines.set([cartLine({ id: "gid://shopify/OrderLineItem/5" })]);
    expect(order.unsubscribe).toHaveBeenCalledTimes(1);
    expect(lines.unsubscribe).toHaveBeenCalledTimes(1);
    expect(settings.unsubscribe).toHaveBeenCalledTimes(1);
    lines.set([cartLine({ id: "gid://shopify/OrderLineItem/6" })]);
    order.set({ id: "gid://shopify/Order/100" });
    await flush();
    await flush();

    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toMatchObject({
      orderId: "gid://shopify/Order/99",
      cartToken: "gid://shopify/Order/99",
      subtotalCents: 500,
      cartLines: [{ lineId: "gid://shopify/OrderLineItem/5" }],
    });
    expect(requests[0]!.body).not.toHaveProperty("countryCode");
    expect(doc.body.all("s-banner")).toHaveLength(1);
  });

  it("starts at most once when a signal notifies synchronously on subscribe", async () => {
    const { fetch, requests } = serverFetch([callout]);
    const doc = fakeDocument();
    let hydrated = false;
    const order = {
      get value() {
        return hydrated ? { id: "gid://shopify/Order/99" } : undefined;
      },
      subscribe: vi.fn((listener: (value: unknown) => void) => {
        hydrated = true;
        listener(order.value);
        listener(order.value);
      }),
    };
    const lines = signal<readonly ShopifyCartLine[]>([cartLine()]);
    const api = shopifyApi({
      order,
      lines,
      cost: { subtotalAmount: { value: { amount: "5.00", currencyCode: "USD" } } },
    } as unknown as Partial<ShopifyCheckoutRuntimeApi>);
    await runOrderStatusExtension({ shopify: api, document: doc, fetch });
    await flush();
    await flush();
    expect(order.subscribe).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(lines.listeners).toBe(0);
    expect(doc.body.all("s-banner")).toHaveLength(1);
  });

  it("does not subscribe without a session token or a subscribable signal", async () => {
    const order = signal<{ id: string } | undefined>(undefined);
    const fetch = vi.fn<typeof globalThis.fetch>();
    await runOrderStatusExtension({
      shopify: shopifyApi({
        order,
        sessionToken: undefined,
      } as unknown as Partial<ShopifyCheckoutRuntimeApi>),
      document: fakeDocument(),
      fetch,
    });
    expect(order.subscribe).not.toHaveBeenCalled();
    expect(
      await runOrderStatusExtension({
        shopify: shopifyApi({ order: { value: undefined } }),
        document: fakeDocument(),
        fetch,
      }),
    ).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("unsubscribes and renders nothing when a hydrated signal throws", async () => {
    const order = signal<{ id: string } | undefined>(undefined);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const api = shopifyApi({ order });
    await runOrderStatusExtension({ shopify: api, document: fakeDocument(), fetch });
    Object.defineProperty(api, "lines", {
      get() {
        throw new Error("broken signal");
      },
    });
    expect(() => order.set({ id: "gid://shopify/Order/99" })).not.toThrow();
    expect(order.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("still starts and removes every other listener when an unsubscriber throws during async hydration", async () => {
    const { fetch, requests } = serverFetch([callout]);
    const doc = fakeDocument();
    const order = signal<{ id: string } | undefined>(undefined);
    const lines = signal<readonly ShopifyCartLine[] | undefined>(undefined);
    const settings = signal<Record<string, unknown>>({
      tenant_id: tenantId,
      slot: "after_details",
    });
    settings.unsubscribe.mockImplementation(() => {
      throw new Error("unsubscribe failed");
    });
    order.unsubscribe.mockImplementation(() => {
      throw new Error("unsubscribe failed");
    });
    const api = shopifyApi({
      order,
      lines,
      settings,
    } as unknown as Partial<ShopifyCheckoutRuntimeApi>);
    await runOrderStatusExtension({ shopify: api, document: doc, fetch });
    order.set({ id: "gid://shopify/Order/99" });
    expect(() => lines.set([cartLine()])).not.toThrow();
    await flush();
    await flush();
    expect(settings.unsubscribe).toHaveBeenCalledTimes(1);
    expect(order.unsubscribe).toHaveBeenCalledTimes(1);
    expect(lines.unsubscribe).toHaveBeenCalledTimes(1);
    expect(lines.listeners).toBe(0);
    expect(requests).toHaveLength(1);
    expect(doc.body.all("s-banner")).toHaveLength(1);
  });

  it("still starts when an earlier unsubscriber throws during synchronous registration", async () => {
    const { fetch, requests } = serverFetch([callout]);
    const doc = fakeDocument();
    const settings = signal<Record<string, unknown>>({
      tenant_id: tenantId,
      slot: "after_details",
    });
    settings.unsubscribe.mockImplementation(() => {
      throw new Error("unsubscribe failed");
    });
    let hydrated = false;
    const order = {
      get value() {
        return hydrated ? { id: "gid://shopify/Order/99" } : undefined;
      },
      subscribe: vi.fn((listener: (value: unknown) => void) => {
        hydrated = true;
        listener(order.value);
      }),
    };
    const lines = signal<readonly ShopifyCartLine[]>([cartLine()]);
    const api = shopifyApi({
      settings,
      order,
      lines,
      cost: { subtotalAmount: { value: { amount: "5.00", currencyCode: "USD" } } },
    } as unknown as Partial<ShopifyCheckoutRuntimeApi>);
    await runOrderStatusExtension({ shopify: api, document: doc, fetch });
    await flush();
    await flush();
    expect(settings.unsubscribe).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(doc.body.all("s-banner")).toHaveLength(1);
  });

  it("mounts checkout once checkoutToken hydrates asynchronously", async () => {
    const { fetch, requests } = serverFetch([callout]);
    const doc = fakeDocument();
    const checkoutToken = signal<string | undefined>(undefined);
    const api = shopifyApi({ checkoutToken } as unknown as Partial<ShopifyCheckoutRuntimeApi>);
    expect(await runCheckoutExtension({ shopify: api, document: doc, fetch })).toBeUndefined();
    expect(checkoutToken.subscribe).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    checkoutToken.set("checkout-token");
    await flush();
    await flush();
    expect(checkoutToken.unsubscribe).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body["cartToken"]).toBe("checkout-token");
    expect(doc.body.all("s-banner")).toHaveLength(1);
  });

  it("re-checks once after registration when a signal changed silently during setup", async () => {
    const { fetch, requests } = serverFetch([callout]);
    const doc = fakeDocument();
    let hydrated = false;
    const order = {
      get value() {
        return hydrated ? { id: "gid://shopify/Order/99" } : undefined;
      },
      subscribe: vi.fn(() => {
        hydrated = true;
        return () => undefined;
      }),
    };
    const api = shopifyApi({ order } as unknown as Partial<ShopifyCheckoutRuntimeApi>);
    await runOrderStatusExtension({ shopify: api, document: doc, fetch });
    await flush();
    await flush();
    expect(requests).toHaveLength(1);
    expect(doc.body.all("s-banner")).toHaveLength(1);
  });

  it("clears the root when the deferred mount fails", async () => {
    const { fetch } = serverFetch([callout]);
    const body = new FakeElement("body");
    const doc: RuntimeDocument & { body: FakeElement } = {
      body,
      createElement: () => {
        throw new Error("render failed");
      },
    };
    const order = signal<{ id: string } | undefined>(undefined);
    await runOrderStatusExtension({ shopify: shopifyApi({ order }), document: doc, fetch });
    body.appendChild(new FakeElement("s-text"));
    order.set({ id: "gid://shopify/Order/99" });
    await flush();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(body.children).toHaveLength(0);
  });
});
