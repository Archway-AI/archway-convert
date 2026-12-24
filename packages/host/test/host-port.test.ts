import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Secret, type GraphqlResponse, type Result, type AdminError } from "@archwayai/host-kit";
import { createFakeWorld } from "@archwayai/host-kit/testing";
import {
  createConvertEvent,
  createHostKitPort,
  hashCartToken,
  HostPortError,
  normalizeOrderId,
  type AdminGraphql,
  type ArchwayEventV1,
  type TenantGrant,
} from "../src/index.ts";
import { createInMemoryHostPort } from "../src/testing.ts";

const TENANT_ID = "0193f9a2-7c1e-7d4a-8b2c-1234567890ab";

const variantNode = (id: number, price: unknown, title = "Hardcover"): Record<string, unknown> => ({
  id: `gid://shopify/ProductVariant/${id}`,
  title,
  price,
  availableForSale: true,
  product: { id: `gid://shopify/Product/${id}`, title: "Story" },
});

const productNode = (n: number, variants: number[], collections: string[]) => ({
  id: `p${n}`,
  title: `Product ${n}`,
  collections: { nodes: collections.map((id) => ({ id })) },
  variants: { nodes: variants.map((v) => stockedVariant(v)) },
});

const inventoryNode = (n: number, extra: Record<string, unknown>, collections?: unknown) => ({
  ...variantNode(n, "10.00"),
  ...extra,
  product: {
    id: `gid://shopify/Product/${n}`,
    title: "Story",
    ...(collections === undefined ? {} : { collections }),
  },
});

const stockedVariant = (n: number, inventoryQuantity: number | null = n) => ({
  id: `v${n}`,
  title: "Default Title",
  price: "5.00",
  availableForSale: true,
  inventoryQuantity,
});

describe("archway.event.v1 envelope", () => {
  it("builds a versioned, IDs-only event for every Convert event name", () => {
    const occurredAt = new Date("2026-12-16T12:00:00.000Z");
    for (const eventName of [
      "checkout_block_viewed",
      "checkout_block_interacted",
      "survey_submitted",
      "checkout_experiment_attributed",
    ] as const) {
      const event = createConvertEvent({
        eventName,
        tenantId: TENANT_ID,
        occurredAt,
        properties: { blockKey: "blk_one", variantKey: "control", position: 1, holdout: true },
      });
      expect(event).toMatchObject({
        schema: "archway.event.v1",
        eventName,
        sourceApp: "archway-convert",
        tenantId: TENANT_ID,
        occurredAt: "2026-12-16T12:00:00.000Z",
        properties: { blockKey: "blk_one", variantKey: "control", position: 1, holdout: true },
      });
      expect(event.eventId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("refuses PII-bearing keys, PII values, and secrets in event properties", () => {
    expect(() =>
      createConvertEvent({
        eventName: "survey_submitted",
        tenantId: TENANT_ID,
        properties: { email: "x" },
      }),
    ).toThrow(/payload/i);
    expect(() =>
      createConvertEvent({
        eventName: "survey_submitted",
        tenantId: TENANT_ID,
        properties: { note: "reach me at buyer@example.com" },
      }),
    ).toThrow(/PII/);
    expect(() =>
      createConvertEvent({
        eventName: "survey_submitted",
        tenantId: TENANT_ID,
        properties: { ref: "shpat_abcdefghijklmnopqrstuvwxyz012345" },
      }),
    ).toThrow(/secret/i);
    expect(() =>
      createConvertEvent({ eventName: "survey_submitted", tenantId: "nope", properties: {} }),
    ).toThrow(/tenant/i);
  });
});

describe("hashCartToken", () => {
  it("is deterministic, tenant-scoped, and never contains the raw token", () => {
    const key = new Secret("k".repeat(32));
    const a = hashCartToken(key, TENANT_ID, "cart-token-123");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(hashCartToken(key, TENANT_ID, "cart-token-123"));
    expect(a).not.toContain("cart-token-123");
    expect(a).not.toBe(hashCartToken(key, randomUUID(), "cart-token-123"));
    expect(a).not.toBe(hashCartToken(new Secret("j".repeat(32)), TENANT_ID, "cart-token-123"));
  });
});

interface RecordedCall {
  readonly query: string;
  readonly variables: Record<string, unknown> | undefined;
  readonly token: string;
}

async function installedGrant(kind: "shopify" | "commerce"): Promise<{
  grant: TenantGrant;
  world: ReturnType<typeof createFakeWorld>;
}> {
  const world = createFakeWorld(kind);
  const installed = await world.installShop(0);
  return {
    world,
    grant: {
      host: world.host,
      shop: installed.shop,
      grant: { tenant: installed.tenant, app: installed.app },
    },
  };
}

function scriptedAdmin(
  answer: (query: string) => Result<GraphqlResponse, AdminError>,
  calls: RecordedCall[],
): AdminGraphql {
  return async (_host, _shop, token, query, variables) => {
    calls.push({ query, variables, token: token.reveal() });
    return answer(query);
  };
}

describe("createHostKitPort (dual-host adapter over @archwayai/host-kit)", () => {
  it.each(["shopify", "commerce"] as const)(
    "writes archway_convert.attribution_source through metafieldsSet on %s with the custody token",
    async (kind) => {
      const { world, grant } = await installedGrant(kind);
      const calls: RecordedCall[] = [];
      const port = createHostKitPort({
        resolveGrant: async (tenantId) => (tenantId === TENANT_ID ? grant : undefined),
        custody: world.custody,
        analytics: async () => {},
        admin: scriptedAdmin(
          () => ({
            ok: true,
            value: { data: { metafieldsSet: { metafields: [{ id: "m1" }], userErrors: [] } } },
          }),
          calls,
        ),
      });

      const outcome = await port.writeOrderMetafield({
        tenantId: TENANT_ID,
        orderId: "5001",
        namespace: "archway_convert",
        key: "attribution_source",
        value: "instagram",
        type: "single_line_text_field",
      });

      expect(outcome).toEqual({ status: "written" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.query).toContain("metafieldsSet");
      expect(calls[0]!.variables).toEqual({
        metafields: [
          {
            ownerId: "gid://shopify/Order/5001",
            namespace: "archway_convert",
            key: "attribution_source",
            type: "single_line_text_field",
            value: "instagram",
          },
        ],
      });
      const held = await world.custody.get(grant.grant);
      expect(calls[0]!.token).toBe(held?.accessToken.reveal());
    },
  );

  it("maps Commerce PENDING_APPROVAL, user errors, transport failures, and unknown tenants", async () => {
    const { world, grant } = await installedGrant("commerce");
    const answers: Array<Result<GraphqlResponse, AdminError>> = [
      {
        ok: true,
        value: {
          data: {
            metafieldsSet: { metafields: [], userErrors: [{ code: "PENDING_APPROVAL" }] },
          },
          extensions: { governance: [{ requestId: "req_1", action: "metafieldsSet" }] },
        },
      },
      {
        ok: true,
        value: { data: { metafieldsSet: { metafields: [], userErrors: [{ message: "bad" }] } } },
      },
      { ok: false, error: { kind: "http", status: 503 } },
      { ok: false, error: { kind: "network", message: "socket hang up near secret-ish text" } },
    ];
    const port = createHostKitPort({
      resolveGrant: async (tenantId) => (tenantId === TENANT_ID ? grant : undefined),
      custody: world.custody,
      analytics: async () => {},
      admin: scriptedAdmin(() => answers.shift()!, []),
    });
    const write = {
      tenantId: TENANT_ID,
      orderId: "gid://shopify/Order/77",
      namespace: "archway_convert",
      key: "attribution_source",
      value: "tiktok",
      type: "single_line_text_field",
    } as const;

    expect(await port.writeOrderMetafield(write)).toEqual({
      status: "pending_approval",
      requestId: "req_1",
    });
    expect(await port.writeOrderMetafield(write)).toEqual({ status: "failed", reason: "refused" });
    expect(await port.writeOrderMetafield(write)).toEqual({
      status: "failed",
      reason: "http_error",
    });
    const network = await port.writeOrderMetafield(write);
    expect(network).toEqual({ status: "failed", reason: "network_error" });
    expect(JSON.stringify(network)).not.toContain("socket");
    expect(await port.writeOrderMetafield({ ...write, tenantId: randomUUID() })).toEqual({
      status: "failed",
      reason: "unknown_tenant",
    });
  });

  it("reports no_token when custody holds no grant for the tenant", async () => {
    const { grant } = await installedGrant("shopify");
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: { get: async () => undefined },
      analytics: async () => {},
      admin: scriptedAdmin(() => {
        throw new Error("must not be called");
      }, []),
    });
    expect(
      await port.writeOrderMetafield({
        tenantId: TENANT_ID,
        orderId: "1",
        namespace: "archway_convert",
        key: "attribution_source",
        value: "podcast",
        type: "single_line_text_field",
      }),
    ).toEqual({ status: "failed", reason: "no_token" });
  });

  it.each(["shopify", "commerce"] as const)(
    "reaches the real host-kit adminGraphql route on %s (fake host refuses unknown mutations)",
    async (kind) => {
      const { world, grant } = await installedGrant(kind);
      const port = createHostKitPort({
        resolveGrant: async () => grant,
        custody: world.custody,
        analytics: async () => {},
      });
      const before = world.fake.requests.length;
      const outcome = await port.writeOrderMetafield({
        tenantId: TENANT_ID,
        orderId: "42",
        namespace: "archway_convert",
        key: "attribution_source",
        value: "google_search",
        type: "single_line_text_field",
      });
      expect(outcome).toEqual({ status: "failed", reason: "http_error" });
      const graphqlCalls = world.fake.requests
        .slice(before)
        .filter((r) => r.method === "POST" && r.path.endsWith("/graphql.json"));
      expect(graphqlCalls).toHaveLength(1);
    },
  );

  it("resolves catalog variants with integer cents and availability", async () => {
    const { world, grant } = await installedGrant("shopify");
    const calls: RecordedCall[] = [];
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: scriptedAdmin(
        () => ({
          ok: true,
          value: {
            data: {
              shop: { currencyCode: "USD" },
              nodes: [
                {
                  id: "gid://shopify/ProductVariant/1",
                  title: "Hardcover",
                  price: "34.5",
                  availableForSale: true,
                  product: { id: "gid://shopify/Product/10", title: "Story" },
                },
                null,
                {
                  id: "gid://shopify/ProductVariant/2",
                  title: "Softcover",
                  price: "19.99",
                  availableForSale: false,
                  product: { id: "gid://shopify/Product/11", title: "Story" },
                },
              ],
            },
          },
        }),
        calls,
      ),
    });
    const variants = await port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: [
        "gid://shopify/ProductVariant/1",
        "gid://shopify/ProductVariant/404",
        "gid://shopify/ProductVariant/2",
      ],
    });
    expect(calls[0]!.variables).toEqual({
      ids: [
        "gid://shopify/ProductVariant/1",
        "gid://shopify/ProductVariant/404",
        "gid://shopify/ProductVariant/2",
      ],
    });
    expect(variants).toEqual([
      {
        variantId: "gid://shopify/ProductVariant/1",
        productId: "gid://shopify/Product/10",
        title: "Story - Hardcover",
        variantTitle: "Hardcover",
        priceCents: 3450,
        currencyCode: "USD",
        available: true,
      },
      {
        variantId: "gid://shopify/ProductVariant/2",
        productId: "gid://shopify/Product/11",
        title: "Story - Softcover",
        variantTitle: "Softcover",
        priceCents: 1999,
        currencyCode: "USD",
        available: false,
      },
    ]);
  });

  it("extracts variantTitle and safe HTTPS imageUrl across variant, collection and product queries", async () => {
    const { world, grant } = await installedGrant("shopify");
    const calls: RecordedCall[] = [];
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      catalogCacheTtlMs: 0,
      admin: scriptedAdmin((query) => {
        if (query.includes("on Collection")) {
          return {
            ok: true,
            value: {
              data: {
                shop: { currencyCode: "USD" },
                nodes: [
                  {
                    id: "col_img",
                    products: {
                      nodes: [
                        {
                          id: "gid://shopify/Product/20",
                          title: "Mug",
                          featuredImage: { url: "https://cdn.shopify.com/s/files/1/mug.jpg" },
                          variants: {
                            nodes: [
                              {
                                id: "gid://shopify/ProductVariant/201",
                                title: "Default Title",
                                price: "18.00",
                                availableForSale: true,
                                image: null,
                              },
                              {
                                id: "gid://shopify/ProductVariant/202",
                                title: "Blue",
                                price: "20.00",
                                availableForSale: true,
                                image: {
                                  url: "https://cdn.shopify.com/s/files/1/mug-blue.jpg?v=2",
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          };
        }
        if (query.includes("on Product {")) {
          return {
            ok: true,
            value: {
              data: {
                shop: { currencyCode: "USD" },
                nodes: [
                  {
                    id: "gid://shopify/Product/30",
                    title: "Hat",
                    featuredImage: { url: "https://cdn.shopify.com/s/files/1/hat.png" },
                    variants: {
                      nodes: [
                        {
                          id: "gid://shopify/ProductVariant/301",
                          title: "One Size",
                          price: "25.00",
                          availableForSale: true,
                          image: { url: "http://insecure.example/hat.png" },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          };
        }
        return {
          ok: true,
          value: {
            data: {
              shop: { currencyCode: "USD" },
              nodes: [
                {
                  id: "gid://shopify/ProductVariant/101",
                  title: "Large",
                  price: "40.00",
                  availableForSale: true,
                  image: { url: "https://cdn.shopify.com/s/files/1/large.jpg" },
                  product: {
                    id: "gid://shopify/Product/10",
                    title: "Tee",
                    featuredImage: { url: "https://cdn.shopify.com/s/files/1/tee.jpg" },
                  },
                },
                {
                  id: "gid://shopify/ProductVariant/102",
                  title: "Default Title",
                  price: "35.00",
                  availableForSale: true,
                  image: { url: "https://user:pass@cdn.shopify.com/bad.jpg" },
                  product: {
                    id: "gid://shopify/Product/11",
                    title: "Cap",
                    featuredImage: { url: "https://cdn.shopify.com/s/files/1/cap.jpg" },
                  },
                },
                {
                  id: "gid://shopify/ProductVariant/103",
                  title: "  ",
                  price: "15.00",
                  availableForSale: true,
                  image: { url: "javascript:alert(1)" },
                  product: {
                    id: "gid://shopify/Product/12",
                    title: "Pin",
                    featuredImage: { url: "https://cdn.shopify.com/bad\nline.jpg" },
                  },
                },
              ],
            },
          },
        };
      }, calls),
    });

    const resolved = await port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: [
        "gid://shopify/ProductVariant/101",
        "gid://shopify/ProductVariant/102",
        "gid://shopify/ProductVariant/103",
      ],
    });
    expect(calls[0]!.query).toContain("image { url }");
    expect(calls[0]!.query).toContain("featuredImage { url }");
    expect(resolved).toEqual([
      {
        variantId: "gid://shopify/ProductVariant/101",
        productId: "gid://shopify/Product/10",
        title: "Tee - Large",
        variantTitle: "Large",
        priceCents: 4000,
        currencyCode: "USD",
        available: true,
        imageUrl: "https://cdn.shopify.com/s/files/1/large.jpg",
      },
      {
        variantId: "gid://shopify/ProductVariant/102",
        productId: "gid://shopify/Product/11",
        title: "Cap",
        priceCents: 3500,
        currencyCode: "USD",
        available: true,
        imageUrl: "https://cdn.shopify.com/s/files/1/cap.jpg",
      },
      {
        variantId: "gid://shopify/ProductVariant/103",
        productId: "gid://shopify/Product/12",
        title: "Pin",
        priceCents: 1500,
        currencyCode: "USD",
        available: true,
      },
    ]);

    const fromCol = await port.resolveCollectionVariants!({
      tenantId: TENANT_ID,
      collectionIds: ["col_img"],
    });
    expect(calls[1]!.query).toContain("featuredImage { url }");
    expect(calls[1]!.query).toContain("image { url }");
    expect(fromCol).toEqual([
      {
        variantId: "gid://shopify/ProductVariant/201",
        productId: "gid://shopify/Product/20",
        title: "Mug",
        priceCents: 1800,
        currencyCode: "USD",
        available: true,
        imageUrl: "https://cdn.shopify.com/s/files/1/mug.jpg",
        collectionIds: ["col_img"],
        manualOrder: 0,
      },
      {
        variantId: "gid://shopify/ProductVariant/202",
        productId: "gid://shopify/Product/20",
        title: "Mug - Blue",
        variantTitle: "Blue",
        priceCents: 2000,
        currencyCode: "USD",
        available: true,
        imageUrl: "https://cdn.shopify.com/s/files/1/mug-blue.jpg?v=2",
        collectionIds: ["col_img"],
        manualOrder: 1,
      },
    ]);

    const fromProd = await port.resolveProductVariants!({
      tenantId: TENANT_ID,
      productIds: ["gid://shopify/Product/30"],
    });
    expect(calls[2]!.query).toContain("featuredImage { url }");
    expect(calls[2]!.query).toContain("image { url }");
    // Insecure variant image falls back to safe product featuredImage.
    expect(fromProd).toEqual([
      {
        variantId: "gid://shopify/ProductVariant/301",
        productId: "gid://shopify/Product/30",
        title: "Hat - One Size",
        variantTitle: "One Size",
        priceCents: 2500,
        currencyCode: "USD",
        available: true,
        imageUrl: "https://cdn.shopify.com/s/files/1/hat.png",
      },
    ]);
  });

  it("preserves variantTitle and imageUrl when merging catalog variants", async () => {
    const { mergeCatalogVariants } = await import("../src/index.ts");
    const merged = mergeCatalogVariants([
      {
        variantId: "v1",
        productId: "p1",
        title: "Tee - Large",
        priceCents: 2500,
        currencyCode: "USD",
        available: true,
        collectionIds: ["c1"],
      },
      {
        variantId: "v1",
        productId: "p1",
        title: "Tee - Large",
        variantTitle: "Large",
        priceCents: 2500,
        currencyCode: "USD",
        available: true,
        imageUrl: "https://cdn.shopify.com/s/files/1/large.jpg",
        collectionIds: ["c2"],
      },
    ]);
    expect(merged).toEqual([
      {
        variantId: "v1",
        productId: "p1",
        title: "Tee - Large",
        variantTitle: "Large",
        priceCents: 2500,
        currencyCode: "USD",
        available: true,
        imageUrl: "https://cdn.shopify.com/s/files/1/large.jpg",
        collectionIds: ["c1", "c2"],
      },
    ]);
  });

  it("reads inventoryQuantity and collection ids, omitting what the host does not report", async () => {
    const { world, grant } = await installedGrant("shopify");
    const calls: RecordedCall[] = [];
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      catalogCacheTtlMs: 0,
      admin: scriptedAdmin(
        () => ({
          ok: true,
          value: {
            data: {
              shop: { currencyCode: "USD" },
              nodes: [
                inventoryNode(
                  1,
                  { inventoryQuantity: 5 },
                  { nodes: [{ id: "c1" }, { id: "c2" }, { id: "c1" }] },
                ),
                inventoryNode(
                  2,
                  { inventoryQuantity: 0 },
                  { edges: [{ node: { id: "c3" } }, { node: {} }] },
                ),
                inventoryNode(3, { inventoryQuantity: null }, { nodes: [] }),
                inventoryNode(4, { inventoryQuantity: 1.5 }),
                inventoryNode(5, { inventoryQuantity: "7" }),
              ],
            },
          },
        }),
        calls,
      ),
    });
    const variants = await port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: [1, 2, 3, 4, 5].map((n) => `gid://shopify/ProductVariant/${n}`),
    });
    expect(calls[0]!.query).toContain("inventoryQuantity");
    expect(calls[0]!.query).toContain("collections(first: 10)");
    expect(variants.map((v) => [v.inventoryQuantity, v.collectionIds])).toEqual([
      [5, ["c1", "c2"]],
      [0, ["c3"]],
      [null, []],
      [undefined, undefined],
      [undefined, undefined],
    ]);
    expect("inventoryQuantity" in variants[3]!).toBe(false);
  });

  it("expands collections and products into bounded, deduplicated variants", async () => {
    const { world, grant } = await installedGrant("shopify");
    const calls: RecordedCall[] = [];
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      catalogCacheTtlMs: 0,
      admin: scriptedAdmin(
        (query) => ({
          ok: true,
          value: {
            data: {
              shop: { currencyCode: "USD" },
              nodes: query.includes("on Collection")
                ? [
                    { id: "colA", products: { nodes: [productNode(1, [1, 2, 3], ["other"])] } },
                    { id: "colB", products: { nodes: [productNode(1, [1, 2, 3], ["other"])] } },
                    null,
                  ]
                : [productNode(7, [70], ["colA"]), null],
            },
          },
        }),
        calls,
      ),
    });

    const collected = await port.resolveCollectionVariants!({
      tenantId: TENANT_ID,
      collectionIds: ["colA", "colB", "colA"],
      limitPerCollection: 2,
    });
    expect(calls[0]!.variables).toEqual({ ids: ["colA", "colB"], productLimit: 2 });
    expect(collected.map((v) => [v.variantId, v.collectionIds])).toEqual([
      ["v1", ["other", "colA", "colB"]],
      ["v2", ["other", "colA", "colB"]],
    ]);

    const products = await port.resolveProductVariants!({
      tenantId: TENANT_ID,
      productIds: ["p7", "missing"],
    });
    expect(calls[1]!.query).toContain("on Product");
    expect(products).toEqual([
      expect.objectContaining({
        variantId: "v70",
        productId: "p7",
        inventoryQuantity: 70,
        collectionIds: ["colA"],
      }),
    ]);

    await expect(
      port.resolveCollectionVariants!({
        tenantId: TENANT_ID,
        collectionIds: Array.from({ length: 30 }, (_, i) => `c${i}`),
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ reason: "aborted" });
    expect(
      await port.resolveCollectionVariants!({ tenantId: TENANT_ID, collectionIds: [] }),
    ).toEqual([]);
    await port.resolveCollectionVariants!({
      tenantId: TENANT_ID,
      collectionIds: Array.from({ length: 30 }, (_, i) => `c${i}`),
    });
    // 30 requested collections are bounded to 10 and sent two per query.
    const tail = calls.slice(2);
    expect(tail).toHaveLength(5);
    for (const recorded of tail) {
      expect((recorded.variables as { ids: string[] }).ids).toHaveLength(2);
    }
  });

  it("caches collection and product expansions per tenant until the TTL elapses", async () => {
    const { world, grant } = await installedGrant("shopify");
    let clock = 0;
    const calls: RecordedCall[] = [];
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      catalogCacheTtlMs: 1_000,
      now: () => clock,
      admin: scriptedAdmin(
        () => ({ ok: true, value: { data: { shop: { currencyCode: "USD" }, nodes: [] } } }),
        calls,
      ),
    });
    const ask = () =>
      port.resolveProductVariants!({ tenantId: TENANT_ID, productIds: ["p1", "p2"] });
    await Promise.all([ask(), ask()]);
    await ask();
    expect(calls).toHaveLength(1);
    clock = 1_000;
    await ask();
    expect(calls).toHaveLength(2);
  });

  it("confirms order ownership by re-reading the order through the tenant's own grant", async () => {
    const { world, grant } = await installedGrant("shopify");
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: async (_h, _s, _t, _q, variables) => ({
        ok: true,
        value: {
          data: {
            order: variables?.["id"] === "gid://shopify/Order/9" ? { id: variables["id"] } : null,
          },
        },
      }),
    });
    expect(await port.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "9" })).toBe(
      "confirmed",
    );
    expect(
      await port.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "gid://shopify/Order/9" }),
    ).toBe("confirmed");
    expect(await port.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "10" })).toBe(
      "not_found",
    );
  });

  it("reports a transient re-read failure as unavailable, never as not_found", async () => {
    const { world, grant } = await installedGrant("shopify");
    const failures: Array<Result<GraphqlResponse, AdminError>> = [
      { ok: false, error: { kind: "http", status: 503 } },
      { ok: false, error: { kind: "http", status: 429 } },
      { ok: false, error: { kind: "network", message: "reset" } },
      { ok: false, error: { kind: "graphql", messages: ["Throttled"] } },
      { ok: true, value: { errors: [{ message: "Internal error" }] } },
    ];
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: scriptedAdmin(() => failures.shift()!, []),
    });
    for (let i = 0; i < 5; i++) {
      expect(await port.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "9" }), `#${i}`).toBe(
        "unavailable",
      );
    }

    const noToken = createHostKitPort({
      resolveGrant: async () => grant,
      custody: { get: async () => undefined },
      analytics: async () => {},
    });
    expect(await noToken.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "9" })).toBe(
      "unavailable",
    );
  });

  it("summarizes an order through the tenant's grant: creation time, shop subtotal and customer", async () => {
    const { world, grant } = await installedGrant("shopify");
    const queries: string[] = [];
    const orders: Record<string, unknown> = {
      "gid://shopify/Order/9": {
        id: "gid://shopify/Order/9",
        createdAt: "2026-12-01T10:00:00Z",
        currentSubtotalPriceSet: { shopMoney: { amount: "42.50", currencyCode: "USD" } },
        customer: { id: "gid://shopify/Customer/77" },
      },
      "gid://shopify/Order/10": {
        id: "gid://shopify/Order/10",
        createdAt: "2026-12-02T10:00:00Z",
        currentSubtotalPriceSet: { shopMoney: { amount: "1500", currencyCode: "JPY" } },
        customer: null,
      },
      "gid://shopify/Order/11": { id: "gid://shopify/Order/11", createdAt: "not a date" },
      "gid://shopify/Order/12": { id: "gid://shopify/Order/99", createdAt: "2026-12-02T10:00:00Z" },
    };
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: async (_h, _s, _t, query, variables) => {
        queries.push(query);
        return { ok: true, value: { data: { order: orders[String(variables?.["id"])] ?? null } } };
      },
    });
    expect(await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "9" })).toEqual({
      status: "found",
      order: {
        orderId: "gid://shopify/Order/9",
        createdAtMs: Date.parse("2026-12-01T10:00:00Z"),
        subtotalCents: 4250,
        currencyCode: "USD",
        customerId: "gid://shopify/Customer/77",
      },
    });
    expect(queries[0]).toContain("currentSubtotalPriceSet");
    expect(queries[0]).toContain("customer { id }");
    expect(
      await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "gid://shopify/Order/10" }),
    ).toEqual({
      status: "found",
      order: {
        orderId: "gid://shopify/Order/10",
        createdAtMs: Date.parse("2026-12-02T10:00:00Z"),
        subtotalCents: 1500,
        currencyCode: "JPY",
      },
    });
    expect(await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "11" })).toEqual({
      status: "unavailable",
    });
    for (const orderId of ["12", "13", "not-an-order"])
      expect(await port.getOrderSummary!({ tenantId: TENANT_ID, orderId }), orderId).toEqual({
        status: "not_found",
      });
  });

  it("answers an aborted order read as unavailable without waiting on the host", async () => {
    const { world, grant } = await installedGrant("shopify");
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: () => new Promise(() => {}),
    });
    const aborted = AbortSignal.abort();
    expect(
      await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "9", signal: aborted }),
    ).toEqual({ status: "unavailable" });
    expect(
      await port.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "9", signal: aborted }),
    ).toBe("unavailable");
    const late = new AbortController();
    const pending = port.getOrderSummary!({
      tenantId: TENANT_ID,
      orderId: "9",
      signal: late.signal,
    });
    late.abort();
    expect(await pending).toEqual({ status: "unavailable" });
  });

  it("rejects a catalog lookup as aborted when its signal fires, without waiting on the host", async () => {
    const { world, grant } = await installedGrant("shopify");
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: () => new Promise(() => {}),
    });
    const controller = new AbortController();
    const pending = port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: ["gid://shopify/ProductVariant/1"],
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toEqual(new HostPortError("aborted"));

    await expect(
      port.resolveCatalogVariants({
        tenantId: TENANT_ID,
        variantIds: ["gid://shopify/ProductVariant/1"],
        signal: AbortSignal.abort(),
      }),
    ).rejects.toEqual(new HostPortError("aborted"));
  });

  it("parses prices strictly and drops Shopify's Default Title from offer titles", async () => {
    const { world, grant } = await installedGrant("shopify");
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: scriptedAdmin(
        () => ({
          ok: true,
          value: {
            data: {
              shop: { currencyCode: "USD" },
              nodes: [
                variantNode(1, null),
                variantNode(2, ""),
                variantNode(3, "-1.00"),
                variantNode(4, "1e3"),
                variantNode(5, "12.345"),
                variantNode(6, 12),
                variantNode(7, "0.1", "Default Title"),
                variantNode(8, "1000"),
              ],
            },
          },
        }),
        [],
      ),
    });
    const variants = await port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `gid://shopify/ProductVariant/${n}`),
    });
    expect(variants.map((v) => [v.variantId, v.title, v.priceCents])).toEqual([
      ["gid://shopify/ProductVariant/5", "Story - Hardcover", 1235],
      ["gid://shopify/ProductVariant/7", "Story", 10],
      ["gid://shopify/ProductVariant/8", "Story - Hardcover", 100000],
    ]);
  });

  it.each([
    ["USD", "12.345", 1235],
    ["JPY", "3500", 3500],
    ["JPY", "3500.00", 3500],
    ["KWD", "12.345", 12345],
    ["IDR", "12.50", 1250],
    ["CLF", "1.0000", 10000],
  ])("prices %s %s at its ISO-4217 exponent", async (currencyCode, price, expected) => {
    const { world, grant } = await installedGrant("shopify");
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      admin: scriptedAdmin(
        () => ({
          ok: true,
          value: { data: { shop: { currencyCode }, nodes: [variantNode(1, price)] } },
        }),
        [],
      ),
    });
    const variants = await port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: ["gid://shopify/ProductVariant/1"],
    });
    expect(variants.map((v) => v.priceCents)).toEqual([expected]);
  });

  it("caches catalog variants per tenant with singleflight coalescing, TTL expiry, and no error caching", async () => {
    const { world, grant } = await installedGrant("shopify");
    let clock = 1_000;
    let shouldFail = false;
    const calls: RecordedCall[] = [];
    const port = createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      catalogCacheTtlMs: 5_000,
      now: () => clock,
      admin: async (_h, _s, token, query, variables) => {
        calls.push({ query, variables, token: token.reveal() });
        if (shouldFail) return { ok: false, error: { kind: "http", status: 503 } };
        return {
          ok: true,
          value: {
            data: {
              shop: { currencyCode: "USD" },
              nodes: [variantNode(1, "19.99")],
            },
          },
        };
      },
    });

    // Concurrent calls for the same tenant+variant coalesce into one GraphQL call.
    const [a, b] = await Promise.all([
      port.resolveCatalogVariants({
        tenantId: TENANT_ID,
        variantIds: ["gid://shopify/ProductVariant/1"],
      }),
      port.resolveCatalogVariants({
        tenantId: TENANT_ID,
        variantIds: ["gid://shopify/ProductVariant/1"],
      }),
    ]);
    expect(calls).toHaveLength(1);
    expect(a).toEqual(b);

    // Subsequent hit within TTL makes zero upstream calls; different tenant is isolated.
    clock += 2_000;
    await port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: ["gid://shopify/ProductVariant/1"],
    });
    expect(calls).toHaveLength(1);
    await port.resolveCatalogVariants({
      tenantId: randomUUID(),
      variantIds: ["gid://shopify/ProductVariant/1"],
    });
    expect(calls).toHaveLength(2);

    // After TTL expires, failures are NOT cached so recovery succeeds on next call.
    clock += 4_000;
    shouldFail = true;
    await expect(
      port.resolveCatalogVariants({
        tenantId: TENANT_ID,
        variantIds: ["gid://shopify/ProductVariant/1"],
      }),
    ).rejects.toEqual(new HostPortError("http_error"));
    expect(calls).toHaveLength(3);
    shouldFail = false;
    const recovered = await port.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: ["gid://shopify/ProductVariant/1"],
    });
    expect(calls).toHaveLength(4);
    expect(recovered).toHaveLength(1);
  });

  it("forwards analytics events to the sink unchanged", async () => {
    const seen: ArchwayEventV1[] = [];
    const port = createHostKitPort({
      resolveGrant: async () => undefined,
      custody: { get: async () => undefined },
      analytics: async (event) => {
        seen.push(event);
      },
    });
    const event = createConvertEvent({
      eventName: "checkout_block_viewed",
      tenantId: TENANT_ID,
      properties: { blockKey: "blk" },
    });
    await port.emitAnalyticsEvent(event);
    expect(seen).toEqual([event]);
  });
});

describe("catalog expansion fidelity and cost bounds", () => {
  const PRODUCT = "gid://shopify/Product/1";
  const available = (n: number, availableForSale: boolean) => ({
    id: `gid://shopify/ProductVariant/${n}`,
    title: `Size ${n}`,
    price: "5.00",
    availableForSale,
    inventoryQuantity: 1,
  });
  const variantsOf = (count: number, onlyAvailable: number, from = 1) =>
    Array.from({ length: count }, (_, i) => available(from + i, from + i === onlyAvailable));

  interface Seen {
    query: string;
    variables: Record<string, unknown>;
  }
  async function hostKit(
    answer: (query: string, variables: Record<string, unknown>) => unknown,
    seen: Seen[] = [],
    extra: { catalogCacheTtlMs?: number } = {},
  ) {
    const { world, grant } = await installedGrant("shopify");
    return createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      catalogCacheTtlMs: 0,
      ...extra,
      admin: async (_host, _shop, _token, query, variables) => {
        seen.push({ query, variables: variables ?? {} });
        return { ok: true, value: { data: answer(query, variables ?? {}) as never } };
      },
    });
  }
  const eligible = (variants: readonly { variantId: string; available: boolean }[]) =>
    variants.filter((variant) => variant.available).map((variant) => variant.variantId);

  it("returns an eligible 11th variant from both adapters (no 10-variant truncation)", async () => {
    const memory = createInMemoryHostPort({
      catalog: Array.from({ length: 11 }, (_, i) => ({
        variantId: `m${i + 1}`,
        productId: "mp",
        title: `m${i + 1}`,
        priceCents: 500,
        currencyCode: "USD",
        available: i + 1 === 11,
        collectionIds: ["col"],
      })),
    });
    const kit = await hostKit((query) => ({
      shop: { currencyCode: "USD" },
      nodes: query.includes("on Collection")
        ? [
            {
              id: "col",
              products: {
                nodes: [{ id: PRODUCT, title: "P", variants: { nodes: variantsOf(11, 11) } }],
              },
            },
          ]
        : [{ id: PRODUCT, title: "P", variants: { nodes: variantsOf(11, 11) } }],
    }));
    const m = await memory.resolveCollectionVariants({
      tenantId: TENANT_ID,
      collectionIds: ["col"],
    });
    expect(eligible(m)).toEqual(["m11"]);
    expect(
      eligible(await memory.resolveProductVariants({ tenantId: TENANT_ID, productIds: ["mp"] })),
    ).toEqual(["m11"]);
    const k = await kit.resolveCollectionVariants!({ tenantId: TENANT_ID, collectionIds: ["col"] });
    expect(eligible(k)).toEqual([`gid://shopify/ProductVariant/11`]);
    const kp = await kit.resolveProductVariants!({ tenantId: TENANT_ID, productIds: [PRODUCT] });
    expect(eligible(kp)).toEqual([`gid://shopify/ProductVariant/11`]);
  });

  it("follows variant pageInfo to a 26th variant, bounded at 100 variants per product", async () => {
    const seen: Seen[] = [];
    const kit = await hostKit((query, variables) => {
      if (query.includes("ConvertResolveMoreProductVariants")) {
        const cursor = variables["cursor"] as string;
        return cursor === "c1"
          ? {
              node: {
                variants: {
                  nodes: variantsOf(50, 26, 26),
                  pageInfo: { hasNextPage: true, endCursor: "c2" },
                },
              },
            }
          : {
              node: {
                variants: {
                  nodes: variantsOf(50, 0, 76),
                  pageInfo: { hasNextPage: true, endCursor: "c3" },
                },
              },
            };
      }
      const product = {
        id: PRODUCT,
        title: "P",
        variants: {
          nodes: variantsOf(25, 0),
          pageInfo: { hasNextPage: true, endCursor: "c1" },
        },
      };
      return {
        shop: { currencyCode: "USD" },
        nodes: query.includes("on Collection")
          ? [{ id: "col", products: { nodes: [product] } }]
          : [product],
      };
    }, seen);
    const products = await kit.resolveProductVariants!({
      tenantId: TENANT_ID,
      productIds: [PRODUCT],
    });
    expect(eligible(products)).toEqual(["gid://shopify/ProductVariant/26"]);
    expect(products).toHaveLength(100);
    expect(seen.filter((c) => c.query.includes("MoreProductVariants"))).toHaveLength(2);
    const collection = await kit.resolveCollectionVariants!({
      tenantId: TENANT_ID,
      collectionIds: ["col"],
      limitPerCollection: 50,
    });
    expect(eligible(collection)).toEqual(["gid://shopify/ProductVariant/26"]);
    expect(collection).toHaveLength(50);
    const memory = createInMemoryHostPort({
      catalog: Array.from({ length: 130 }, (_, i) => ({
        variantId: `m${i + 1}`,
        productId: "mp",
        title: "t",
        priceCents: 1,
        currencyCode: "USD",
        available: i + 1 === 26,
      })),
    });
    const m = await memory.resolveProductVariants({ tenantId: TENANT_ID, productIds: ["mp"] });
    expect(m).toHaveLength(100);
    expect(eligible(m)).toEqual(["m26"]);
  });

  it("keys the cache per id and answers in caller order whatever the cache holds", async () => {
    const ids = Array.from({ length: 21 }, (_, i) => `p${i + 1}`);
    const colIds = Array.from({ length: 10 }, (_, i) => `c${i + 1}`);
    const answer = (query: string, variables: Record<string, unknown>) => {
      const asked = variables["ids"] as string[];
      return {
        shop: { currencyCode: "USD" },
        nodes: query.includes("on Collection")
          ? asked.map((id) => ({
              id,
              products: {
                nodes: [
                  {
                    id: `prod-${id}`,
                    title: id,
                    variants: {
                      nodes: Array.from({ length: 3 }, (_, v) => ({
                        ...available(1, true),
                        id: `${id}-v${v}`,
                      })),
                    },
                  },
                ],
              },
            }))
          : asked.map((id) => ({
              id,
              title: id,
              variants: {
                nodes: Array.from({ length: 10 }, (_, v) => ({
                  ...available(1, true),
                  id: `${id}-v${v}`,
                })),
              },
            })),
      };
    };
    const cold = await hostKit(answer, [], { catalogCacheTtlMs: 0 });
    const warmed = await hostKit(answer, [], { catalogCacheTtlMs: 60_000 });
    const reversedProducts = [...ids].reverse().slice(0, 50);
    const reversedCollections = [...colIds].reverse();
    await warmed.resolveProductVariants!({ tenantId: TENANT_ID, productIds: ids });
    await warmed.resolveCollectionVariants!({ tenantId: TENANT_ID, collectionIds: colIds });
    for (const [warm, coldPort] of [[warmed, cold]] as const) {
      const w = await warm.resolveProductVariants!({
        tenantId: TENANT_ID,
        productIds: reversedProducts,
      });
      const c = await coldPort.resolveProductVariants!({
        tenantId: TENANT_ID,
        productIds: reversedProducts,
      });
      expect(w.map((v) => v.variantId)).toEqual(c.map((v) => v.variantId));
      expect(w[0]!.productId).toBe("p21");
      const wc = await warm.resolveCollectionVariants!({
        tenantId: TENANT_ID,
        collectionIds: reversedCollections,
      });
      const cc = await coldPort.resolveCollectionVariants!({
        tenantId: TENANT_ID,
        collectionIds: reversedCollections,
      });
      expect(wc.map((v) => v.variantId)).toEqual(cc.map((v) => v.variantId));
      expect(wc[0]!.variantId).toBe("c10-v0");
    }
  });

  it("fetches only cache-missing ids", async () => {
    const seen: Seen[] = [];
    const kit = await hostKit(
      (_query, variables) => ({
        shop: { currencyCode: "USD" },
        nodes: (variables["ids"] as string[]).map((id) => ({
          id,
          title: id,
          variants: { nodes: [available(1, true)] },
        })),
      }),
      seen,
      { catalogCacheTtlMs: 60_000 },
    );
    await kit.resolveProductVariants!({ tenantId: TENANT_ID, productIds: ["a", "b"] });
    await kit.resolveProductVariants!({ tenantId: TENANT_ID, productIds: ["b", "c", "a"] });
    expect(seen.map((c) => c.variables["ids"])).toEqual([["a", "b"], ["c"]]);
  });

  it("chunks every query so none exceeds its expansion bound or asks for redundant connections", async () => {
    const seen: Seen[] = [];
    const kit = await hostKit(
      (query, variables) => ({
        shop: { currencyCode: "USD" },
        nodes: (variables["ids"] as string[]).map((id) =>
          query.includes("on Collection") ? { id, products: { nodes: [] } } : null,
        ),
      }),
      seen,
    );
    await kit.resolveCatalogVariants({
      tenantId: TENANT_ID,
      variantIds: Array.from({ length: 200 }, (_, i) => `v${i}`),
    });
    expect(seen).toHaveLength(5);
    expect(seen.every((c) => (c.variables["ids"] as string[]).length <= 40)).toBe(true);
    expect(seen[0]!.query).toContain("collections(first: 10)");
    seen.length = 0;
    await kit.resolveCollectionVariants!({
      tenantId: TENANT_ID,
      collectionIds: Array.from({ length: 25 }, (_, i) => `c${i}`),
      limitPerCollection: 50,
    });
    expect(seen).toHaveLength(5);
    for (const c of seen) {
      expect((c.variables["ids"] as string[]).length).toBeLessThanOrEqual(2);
      expect(c.variables["productLimit"]).toBe(12);
      expect(c.query).not.toContain("collections(");
      expect(c.query).toContain("variants(first: 25)");
    }
    seen.length = 0;
    await kit.resolveProductVariants!({
      tenantId: TENANT_ID,
      productIds: Array.from({ length: 60 }, (_, i) => `p${i}`),
    });
    expect(seen).toHaveLength(4);
    for (const c of seen) {
      expect((c.variables["ids"] as string[]).length).toBeLessThanOrEqual(15);
      expect(c.query).not.toContain("collections(");
    }
  });
});

describe("bounded pagination", () => {
  const vnode = (n: number, availableForSale = true) => ({
    id: `pv${n}`,
    title: `Size ${n}`,
    price: "5.00",
    availableForSale,
    inventoryQuantity: 1,
  });
  async function kitWith(
    answer: (query: string, variables: Record<string, unknown>) => unknown,
    seen: { query: string; variables: Record<string, unknown> }[] = [],
    onCall?: () => void,
  ) {
    const { world, grant } = await installedGrant("shopify");
    return createHostKitPort({
      resolveGrant: async () => grant,
      custody: world.custody,
      analytics: async () => {},
      catalogCacheTtlMs: 0,
      admin: async (_host, _shop, _token, query, variables) => {
        seen.push({ query, variables: variables ?? {} });
        onCall?.();
        return { ok: true, value: { data: answer(query, variables ?? {}) as never } };
      },
    });
  }

  it("stops after one follow-up when an empty page repeats its cursor", async () => {
    const seen: { query: string; variables: Record<string, unknown> }[] = [];
    const port = await kitWith((query) => {
      if (query.includes("ResolveMoreProductVariants")) {
        return {
          node: { variants: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "c" } } },
        };
      }
      return {
        shop: { currencyCode: "USD" },
        nodes: [
          {
            id: "p1",
            title: "P",
            variants: {
              nodes: [vnode(1)],
              pageInfo: { hasNextPage: true, endCursor: "c" },
            },
          },
        ],
      };
    }, seen);
    const out = await port.resolveProductVariants!({ tenantId: TENANT_ID, productIds: ["p1"] });
    expect(out.map((v) => v.variantId)).toEqual(["pv1"]);
    expect(seen.filter((c) => c.query.includes("ResolveMoreProductVariants"))).toHaveLength(1);
  });

  it("makes no follow-up request once the signal aborts", async () => {
    const controller = new AbortController();
    const seen: { query: string; variables: Record<string, unknown> }[] = [];
    const port = await kitWith(
      () => ({
        shop: { currencyCode: "USD" },
        nodes: [
          {
            id: "p1",
            title: "P",
            variants: { nodes: [vnode(1)], pageInfo: { hasNextPage: true, endCursor: "c1" } },
          },
        ],
      }),
      seen,
      () => controller.abort(),
    );
    await expect(
      port.resolveProductVariants!({
        tenantId: TENANT_ID,
        productIds: ["p1"],
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ reason: "aborted" });
    expect(seen).toHaveLength(1);
  });

  it("finds an eligible variant on a second page of collection products, in both adapters", async () => {
    const products = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => ({
        id: `cp${from + i}`,
        title: `P${from + i}`,
        variants: { nodes: [vnode(from + i, from + i === 13)] },
      }));
    const seen: { query: string; variables: Record<string, unknown> }[] = [];
    const kit = await kitWith(
      (query) =>
        query.includes("ResolveMoreCollectionProducts")
          ? {
              node: {
                products: {
                  nodes: products(13, 13),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            }
          : {
              shop: { currencyCode: "USD" },
              nodes: [
                {
                  id: "col",
                  products: {
                    nodes: products(1, 12),
                    pageInfo: { hasNextPage: true, endCursor: "next" },
                  },
                },
              ],
            },
      seen,
    );
    const fromKit = await kit.resolveCollectionVariants!({
      tenantId: TENANT_ID,
      collectionIds: ["col"],
    });
    expect(fromKit.filter((v) => v.available).map((v) => v.variantId)).toEqual(["pv13"]);
    expect(seen.every((c) => (c.variables["productLimit"] ?? 12) === 12)).toBe(true);

    const memory = createInMemoryHostPort({
      catalog: Array.from({ length: 13 }, (_, i) => ({
        variantId: `pv${i + 1}`,
        productId: `cp${i + 1}`,
        title: `P${i + 1}`,
        priceCents: 500,
        currencyCode: "USD",
        available: i + 1 === 13,
        collectionIds: ["col"],
      })),
    });
    const fromMemory = await memory.resolveCollectionVariants({
      tenantId: TENANT_ID,
      collectionIds: ["col"],
    });
    expect(fromMemory.filter((v) => v.available).map((v) => v.variantId)).toEqual(["pv13"]);
  });

  it("parses host-supplied manualOrder and bestsellerRank and merges them without discarding", async () => {
    const port = await kitWith(() => ({
      shop: { currencyCode: "USD" },
      nodes: [
        {
          id: "p1",
          title: "P",
          variants: {
            nodes: [
              { ...vnode(1), manualOrder: 7, bestsellerRank: 2 },
              { ...vnode(2), manualOrder: -1 },
            ],
          },
        },
      ],
    }));
    const out = await port.resolveProductVariants!({ tenantId: TENANT_ID, productIds: ["p1"] });
    expect(out[0]).toMatchObject({ manualOrder: 7, bestsellerRank: 2 });
    expect(out[1]?.manualOrder).toBeUndefined();
  });
});

describe("createInMemoryHostPort (test adapter)", () => {
  it("records metafield writes, events, and serves a scripted catalog", async () => {
    const port = createInMemoryHostPort({
      catalog: [
        {
          variantId: "v1",
          productId: "p1",
          title: "One",
          priceCents: 100,
          currencyCode: "USD",
          available: true,
        },
      ],
    });
    expect(
      await port.writeOrderMetafield({
        tenantId: TENANT_ID,
        orderId: "o1",
        namespace: "archway_convert",
        key: "attribution_source",
        value: "podcast",
        type: "single_line_text_field",
      }),
    ).toEqual({ status: "written" });
    expect(port.metafieldWrites).toHaveLength(1);
    expect(
      await port.resolveCatalogVariants({ tenantId: TENANT_ID, variantIds: ["v1", "v2"] }),
    ).toEqual([
      {
        variantId: "v1",
        productId: "p1",
        title: "One",
        priceCents: 100,
        currencyCode: "USD",
        available: true,
      },
    ]);
    const event = createConvertEvent({
      eventName: "survey_submitted",
      tenantId: TENANT_ID,
      properties: {},
    });
    await port.emitAnalyticsEvent(event);
    expect(port.events).toEqual([event]);
    port.failMetafieldWrites("http_error");
    expect(
      await port.writeOrderMetafield({
        tenantId: TENANT_ID,
        orderId: "o2",
        namespace: "archway_convert",
        key: "attribution_source",
        value: "podcast",
        type: "single_line_text_field",
      }),
    ).toEqual({ status: "failed", reason: "http_error" });
    expect(await port.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "o1" })).toBe(
      "confirmed",
    );
  });

  it("scripts order summaries and records every order lookup", async () => {
    const port = createInMemoryHostPort({ foreignOrderIds: ["foreign"] });
    const found = await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "o1" });
    expect(found).toMatchObject({ status: "found", order: { orderId: "o1" } });
    expect(await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "foreign" })).toEqual({
      status: "not_found",
    });
    const scripted = {
      status: "found",
      order: { orderId: "o2", createdAtMs: 1, subtotalCents: 900, customerId: "c" },
    } as const;
    port.setOrderSummary("o2", scripted);
    expect(await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "o2" })).toEqual(scripted);
    port.setOrderSummary("o2", undefined);
    port.setOrderOwnership("unavailable");
    expect(await port.getOrderSummary!({ tenantId: TENANT_ID, orderId: "o2" })).toEqual({
      status: "unavailable",
    });
    const signal = new AbortController().signal;
    await port.confirmOrderOwnership({ tenantId: TENANT_ID, orderId: "o3", signal });
    expect(port.orderLookups.map((l) => [l.kind, l.orderId])).toEqual([
      ["summary", "o1"],
      ["summary", "foreign"],
      ["summary", "o2"],
      ["summary", "o2"],
      ["ownership", "o3"],
    ]);
    expect(port.orderLookups.at(-1)?.signal).toBe(signal);
  });
});

describe("normalizeOrderId", () => {
  it("canonicalizes numeric ids and order GIDs to one form and refuses everything else", () => {
    expect(normalizeOrderId("7001")).toBe("gid://shopify/Order/7001");
    expect(normalizeOrderId("gid://shopify/Order/7001")).toBe("gid://shopify/Order/7001");
    for (const bad of [
      "",
      " 7001 ",
      "0",
      "007001",
      "o-1",
      "buyer@example.com",
      "123-45-6789",
      "gid://shopify/Product/7001",
      "gid://shopify/Order/7001?x=1",
      "7001\n",
      "7001\u0000",
      "1".repeat(21),
    ]) {
      expect(normalizeOrderId(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("canonicalizes the Thank-You OrderIdentity GID to the Order GID", () => {
    expect(normalizeOrderId("gid://shopify/OrderIdentity/7001")).toBe("gid://shopify/Order/7001");
    expect(normalizeOrderId("gid://shopify/OrderIdentity/7001", "archway")).toBe(
      "gid://shopify/Order/7001",
    );
    for (const bad of [
      "gid://shopify/OrderIdentity/",
      "gid://shopify/OrderIdentity/0",
      "gid://shopify/OrderIdentity/007001",
      "gid://shopify/OrderIdentity/70a1",
      "gid://shopify/OrderIdentity/7001?x=1",
      "gid://shopify/OrderIdentity/7001/",
      " gid://shopify/OrderIdentity/7001",
      "gid://shopify/OrderIdentity/7001\n",
      `gid://shopify/OrderIdentity/${"1".repeat(21)}`,
      "gid://archway/OrderIdentity/7001",
    ]) {
      expect(normalizeOrderId(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});
