import { expect, test } from "vitest";
import {
  createMemoryStorefrontResolver,
  createStorefrontResolver,
  type StorefrontVariant,
} from "../src/storefront.ts";

const variant: StorefrontVariant & { __typename: string } = {
  __typename: "ProductVariant",
  id: "v",
  title: "Large",
  availableForSale: true,
  price: { amount: "0.29", currencyCode: "USD" },
  compareAtPrice: { amount: "12.9", currencyCode: "USD" },
  image: { url: "https://example.com/shirt.png", altText: null },
  product: { id: "p", handle: "shirt", title: "Shirt", tags: ["sale"] },
  sellingPlanAllocations: {
    nodes: [
      {
        sellingPlan: { id: "plan" },
        priceAdjustments: [
          {
            price: { amount: "0.2500", currencyCode: "USD" },
            compareAtPrice: { amount: "0.29", currencyCode: "USD" },
          },
        ],
      },
    ],
  },
};
const firstPage = {
  ...variant,
  sellingPlanAllocations: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "next" } },
};
const binding = {
  slotKey: "hero",
  variantId: "v",
  badge: "Featured",
  customAttributes: [{ key: "_offer", value: "yes" }],
};
const plan = { ...binding, slotKey: "subscription", sellingPlanId: "plan" };
const origin = "https://shop.example.com";

test("batch query uses the versioned endpoint and maps live prices back to each slot", async () => {
  const requests: unknown[] = [];
  const client = createStorefrontResolver({
    origin,
    headers: { "X-Shopify-Storefront-Access-Token": "fixture", "content-type": "text/plain" },
    fetch: async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method,
        headers: Object.fromEntries(new Headers(init?.headers)),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json({ data: { nodes: [null, variant] } });
    },
  });
  const offers = await client.resolve([{ slotKey: "absent", variantId: "unknown" }, binding, plan]);
  expect(requests).toEqual([
    {
      url: origin + "/api/2026-10/graphql.json",
      method: "POST",
      headers: expect.objectContaining({
        "x-shopify-storefront-access-token": "fixture",
        "content-type": "application/json",
      }),
      body: {
        query: expect.stringContaining("nodes(ids: $variantIds)"),
        variables: { variantIds: ["unknown", "v"], includeSellingPlans: true },
      },
    },
  ]);
  expect(offers).toMatchObject([
    {
      ...binding,
      title: "Large",
      priceCents: 29,
      compareAtPriceCents: 1290,
      product: variant.product,
      image: variant.image,
      currencyCode: "USD",
      availableForSale: true,
    },
    { ...plan, priceCents: 25, compareAtPriceCents: 29 },
  ]);
});

test("excludes sold-out, unknown, subscription-only one-time offers and unallocated plans", async () => {
  const resolver = createMemoryStorefrontResolver([
    variant,
    { ...variant, id: "sold", availableForSale: false },
    { ...variant, id: "sub", product: { ...variant.product, requiresSellingPlan: true } },
  ]);
  expect(
    await resolver.resolve([
      { ...binding, variantId: "unknown" },
      { ...binding, variantId: "sold" },
      { ...binding, variantId: "sub" },
      { ...plan, sellingPlanId: "absent" },
    ]),
  ).toEqual([]);
});

test.each([
  ["JPY", "100.0", 100],
  ["BHD", "1.125", 1125],
  ["USD", "90071992547409.91", Number.MAX_SAFE_INTEGER],
] as const)("exact minor units for %s", async (currencyCode, amount, expected) => {
  const resolver = createMemoryStorefrontResolver([
    { ...variant, price: { amount, currencyCode }, compareAtPrice: null },
  ]);
  expect(await resolver.resolve([binding])).toMatchObject([
    { priceCents: expected, compareAtPriceCents: null },
  ]);
});

test.each(["1.501", "-1.0", "1e2", "90071992547409.92"])(
  "rejects nonrepresentable USD price %s",
  async (amount) => {
    const resolver = createMemoryStorefrontResolver([
      { ...variant, price: { amount, currencyCode: "USD" } },
    ]);
    await expect(resolver.resolve([binding])).rejects.toThrow();
  },
);

test.each([
  Response.json({}, { status: 503 }),
  Response.json({ errors: [{ message: "failure" }], data: { nodes: [variant] } }),
  Response.json({ data: { nodes: [{ ...variant, availableForSale: "false" }] } }),
])("rejects failed or malformed storefront responses", async (response) => {
  const resolver = createStorefrontResolver({ origin, fetch: async () => response });
  await expect(resolver.resolve([binding])).rejects.toThrow();
});

test("chunks large batches and skips empty requests", async () => {
  const batches: [number, boolean][] = [];
  const resolver = createStorefrontResolver({
    origin,
    fetch: async (_, init) => {
      const { variables }: { variables: { variantIds: string[]; includeSellingPlans: boolean } } =
        JSON.parse(String(init?.body));
      batches.push([variables.variantIds.length, variables.includeSellingPlans]);
      return Response.json({ data: { nodes: [] } });
    },
  });
  await resolver.resolve([]);
  await resolver.resolve([
    ...Array.from({ length: 250 }, (_, i) => ({ ...binding, variantId: String(i) })),
    plan,
  ]);
  expect(batches).toEqual([
    [250, false],
    [1, true],
  ]);
});

test("rejects invalid currency codes in memory as in live responses", async () => {
  const resolver = createMemoryStorefrontResolver([
    { ...variant, price: { amount: "1", currencyCode: "usd" }, compareAtPrice: null },
  ]);
  await expect(resolver.resolve([binding])).rejects.toThrow();
});

test("finds a requested plan beyond the first page of allocations", async () => {
  const requests: unknown[] = [];
  const resolver = createStorefrontResolver({
    origin,
    fetch: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)).variables);
      return Response.json({
        data: {
          nodes: [
            {
              ...variant,
              sellingPlanAllocations:
                requests.length === 1
                  ? { nodes: [], pageInfo: { hasNextPage: true, endCursor: "next" } }
                  : {
                      ...variant.sellingPlanAllocations,
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
            },
          ],
        },
      });
    },
  });
  expect(await resolver.resolve([plan])).toMatchObject([{ sellingPlanId: "plan", priceCents: 25 }]);
  expect(requests[1]).toMatchObject({ variantIds: ["v"], after: "next" });
});

test.each([
  { timeoutMs: 0 },
  { timeoutMs: Infinity },
  { maxSellingPlanPages: 0 },
  { maxSellingPlanPages: 1.5 },
])("rejects invalid limits %o", (options) => {
  expect(() => createStorefrontResolver({ origin, ...options })).toThrow(RangeError);
});

test("propagates caller cancellation on a subsequent page", async () => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const resolver = createStorefrontResolver({
    origin,
    fetch: async (_, init) => {
      if (!init?.signal) throw new Error("Missing signal");
      signals.push(init.signal);
      if (signals.length === 1) return Response.json({ data: { nodes: [firstPage] } });
      controller.abort(new Error("Stopped by caller"));
      init.signal.throwIfAborted();
      throw new Error("Ignored cancellation");
    },
  });
  await expect(resolver.resolve([plan], controller.signal)).rejects.toThrow("Stopped by caller");
  expect(signals[0]).not.toBe(signals[1]);
});

test("times out even with a caller signal", async () => {
  const resolver = createStorefrontResolver({
    origin,
    timeoutMs: 5,
    fetch: async (_, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error("Missing signal");
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  await expect(resolver.resolve([binding], new AbortController().signal)).rejects.toMatchObject({
    name: "TimeoutError",
  });
});

test("cancels failed response bodies and preserves the HTTP error if cancellation fails", async () => {
  let cancelled = false;
  const resolver = createStorefrontResolver({
    origin,
    fetch: async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
            throw new Error("Cancel failed");
          },
        }),
        { status: 503 },
      ),
  });
  await expect(resolver.resolve([binding])).rejects.toThrow("HTTP 503");
  expect(cancelled).toBe(true);
});

test.each([undefined, null])("reports all GraphQL errors when data is %s", async (data) => {
  const resolver = createStorefrontResolver({
    origin,
    fetch: async () =>
      Response.json({ errors: [{ message: "First" }, { message: "Second" }], data }),
  });
  await expect(resolver.resolve([binding])).rejects.toMatchObject({
    name: "StorefrontGraphqlError",
    message: expect.stringMatching(/First.*Second/),
  });
});

test("skips unrelated nodes while resolving valid variants without selling plans", async () => {
  const resolver = createStorefrontResolver({
    origin,
    fetch: async (_, init) => {
      const { query, variables } = JSON.parse(String(init?.body));
      expect(query).toContain("__typename");
      expect(query).toContain("@include(if: $includeSellingPlans)");
      expect(variables.includeSellingPlans).toBe(false);
      return Response.json({
        data: {
          nodes: [
            {},
            { __typename: "Product" },
            null,
            { ...variant, sellingPlanAllocations: undefined },
          ],
        },
      });
    },
  });
  expect(await resolver.resolve([binding])).toMatchObject([{ priceCents: 29 }]);
});

test.each([null, { __typename: "ProductVariant", id: "v", availableForSale: false }])(
  "drops all offers for a variant lost during pagination (%o)",
  async (next) => {
    let first = true;
    const resolver = createStorefrontResolver({
      origin,
      fetch: async () => {
        const nodes = first ? [firstPage, { ...variant, id: "other" }] : [next];
        first = false;
        return Response.json({ data: { nodes } });
      },
    });
    expect(
      await resolver.resolve([binding, plan, { ...binding, variantId: "other" }]),
    ).toMatchObject([{ variantId: "other" }]);
  },
);

test.each([
  [undefined, 10],
  [2, 2],
] as const)(
  "caps allocation pages at %s including the first",
  async (maxSellingPlanPages, limit) => {
    let requests = 0;
    const resolver = createStorefrontResolver({
      origin,
      maxSellingPlanPages,
      fetch: async () => {
        if (++requests > limit) throw new Error("Exceeded request budget");
        return Response.json({
          data: {
            nodes: [
              {
                ...variant,
                sellingPlanAllocations: {
                  nodes: [],
                  pageInfo: { hasNextPage: true, endCursor: String(requests) },
                },
              },
            ],
          },
        });
      },
    });
    await expect(resolver.resolve([plan])).rejects.toThrow(/selling plan page limit/i);
    expect(requests).toBe(limit);
  },
);
