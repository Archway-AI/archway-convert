import { randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  createHostKitPort,
  Secret,
  type CatalogVariant,
  type HostKitPortDeps,
  type TenantGrant,
} from "@archwayai/convert-host";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MAX_SIGNED_BODY_BYTES, type ApiDeps } from "../src/app.ts";
import { createHarness, type Harness } from "./support/harness.ts";

let h: Harness;
let tenantId: string;
let paused: string;
const context = {
  cart: {
    currencyCode: "USD",
    subtotalCents: 100,
    lines: [{ lineId: "a", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 100 }],
  },
  copurchaseEdges: [
    {
      sourceProductId: "p",
      targetProductId: "untrusted",
      targetVariantId: "fake",
      cooccurrenceCount: 99,
      support: 1,
      confidence: 1,
      lift: 1,
    },
  ],
};
const body = { rulesetId: "related", context };
function post(headers: Record<string, string>, payload: unknown = body, server = h) {
  return server.app.request("/v1/offers", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
}
const NO_STORE = "private, no-store";
const storefrontSession: NonNullable<ApiDeps["resolveStorefrontSession"]> = (req) => {
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer storefront:")) return null;
  return { tenantId: auth.slice("Bearer storefront:".length) };
};
const bearer = (tenant: string) => ({ authorization: `Bearer storefront:${tenant}` });
const cartLine = (overrides: Record<string, unknown> = {}) => ({
  ...context.cart.lines[0],
  ...overrides,
});
const cartOf = (...lines: Record<string, unknown>[]) => ({ ...context.cart, lines });

async function addRuleset(
  server: Harness,
  tenant: string,
  key: string,
  rules: readonly Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Promise<void> {
  const definition = { id: key, name: key, version: 1, enabled: true, rules, ...extra };
  await withTenantTransaction(server.db.pool, tenant, async (client) => {
    await client.query(
      "insert into convert.rulesets(tenant_id,key,name,definition_json,enabled) values ($1,$2,$2,$3,true)",
      [tenant, key, definition],
    );
  });
}

const candidateIds = async (response: Response) =>
  ((await response.json()) as { candidates: { variantId: string }[] }).candidates.map(
    (candidate) => candidate.variantId,
  );
const listing = (id: string, price: string) => ({
  id,
  title: "Default Title",
  price,
  availableForSale: true,
  inventoryQuantity: 1,
});
const numbered = (prefix: string) => Array.from({ length: 150 }, (_, i) => `${prefix}-${i}`);

const staticOffer = (variantId: string) => ({ type: "static_variants", variantIds: [variantId] });
const stocked = (
  variantId: string,
  inventoryQuantity: CatalogVariant["inventoryQuantity"],
  extra: Partial<CatalogVariant> = {},
): CatalogVariant => ({
  productId: `product-of-${variantId}`,
  variantId,
  title: variantId,
  priceCents: 200,
  currencyCode: "USD",
  available: true,
  inventoryQuantity,
  ...extra,
});

/** A harness whose host is the production port over a scripted Admin GraphQL answer. */
async function hostKitHarness(
  answer: (query: string, ids: readonly string[]) => readonly unknown[],
): Promise<{ server: Harness; tenant: string; queries: string[] }> {
  const queries: string[] = [];
  const grant = {} as TenantGrant;
  const hostPort = createHostKitPort({
    resolveGrant: async () => grant,
    custody: {
      get: async () => ({ accessToken: new Secret("access-token-for-tests") }),
    } as unknown as HostKitPortDeps["custody"],
    analytics: async () => {},
    catalogCacheTtlMs: 0,
    admin: async (_host, _shop, _token, query, variables) => {
      queries.push(query);
      const ids = (variables?.["ids"] as string[] | undefined) ?? [];
      return {
        ok: true,
        value: { data: { shop: { currencyCode: "USD" }, nodes: answer(query, ids) } },
      };
    },
  });
  const server = await createHarness({ resolveStorefrontSession: storefrontSession, hostPort });
  return { server, tenant: await server.provisionTenant("kit", false), queries };
}

const targetedDefinition = {
  id: "targeted",
  name: "Targeted",
  version: 1,
  enabled: true,
  rules: [
    {
      id: "match",
      match: "all",
      conditions: [
        {
          type: "product_metafield",
          namespace: "details",
          key: "color",
          operator: "equals",
          value: "blue",
        },
        { type: "inventory_level", variantIds: ["offer"], min: 2 },
      ],
      action: {
        type: "static_variants",
        variantIds: ["offer"],
        copyOverride: { heading: "For {{metadata.category}}", badge: "{{cart.currency}}" },
      },
    },
  ],
};

beforeAll(async () => {
  h = await createHarness({ resolveStorefrontSession: storefrontSession });
  tenantId = await h.provisionTenant("active", false);
  paused = await h.provisionTenant("paused", false);
  for (const id of [tenantId, paused]) {
    await withTenantTransaction(h.db.pool, id, async (client) => {
      const definition = {
        id: "related",
        name: "Related",
        enabled: true,
        version: 1,
        rules: [
          {
            id: "pair",
            match: "all",
            conditions: [{ type: "cart_contains_product", operator: "all", productIds: ["p"] }],
            action: { type: "copurchase" },
          },
        ],
      };
      await client.query(
        `insert into convert.rulesets(tenant_id,key,name,definition_json,enabled) values ($1,'related','Related',$2,true),($1,'disabled','Disabled',$2,false)`,
        [id, definition],
      );
      await client.query(
        `insert into convert.copurchase_edges(tenant_id,source_product_id,target_product_id,target_variant_id,cooccurrence_count,support,confidence) values ($1,'p','q',$2,10,0.2,0.5)`,
        [id, id === tenantId ? "live" : "foreign"],
      );
      if (id === paused)
        await client.query("update convert.tenants set status='paused' where tenant_id=$1", [id]);
    });
  }
  await addRuleset(h, tenantId, "targeted", targetedDefinition.rules);
});
afterAll(async () => h.db.drop());

it("evaluates the SDK body against only the active tenant's live edges", async () => {
  for (const header of ["x-tenant-id", "X-Archway-Tenant-Id"]) {
    const res = await post({
      authorization: "Bearer storefront:" + tenantId,
      [header]: tenantId,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      rulesetId: "related",
      matchedRuleIds: ["pair"],
      candidates: [expect.objectContaining({ variantId: "live", sourceRuleId: "pair" })],
    });
  }
});
it("hides inactive, unknown and disabled rulesets behind one response", async () => {
  for (const [id, key] of [
    [paused, "related"],
    [randomUUID(), "related"],
    [tenantId, "disabled"],
    [tenantId, "missing"],
  ] as const) {
    const res = await post(
      { authorization: "Bearer storefront:" + id, "x-tenant-id": id },
      { ...body, rulesetId: key },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "ruleset_not_found" });
  }
});
it("rejects unauthenticated requests, conflicting tenants, unbounded bodies and unexpected nested fields", async () => {
  const headers = { authorization: "Bearer storefront:" + tenantId, "x-tenant-id": tenantId };
  expect((await post({})).status).toBe(401);
  expect((await post({ "x-tenant-id": tenantId })).status).toBe(401);
  expect((await post({ ...headers, "x-archway-tenant-id": paused })).status).toBe(403);
  expect((await post(headers, "x".repeat(MAX_SIGNED_BODY_BYTES))).status).toBe(413);
  for (const invalid of [
    { ...body, rulesetId: "invalid key" },
    { ...body, context: { ...context, customer: { name: "invalid" } } },
    { ...body, context: { ...context, cart: { ...context.cart, lines: [{}] } } },
  ]) {
    expect((await post(headers, invalid)).status).toBe(400);
  }
});
it("fails closed with 401 when no resolveStorefrontSession resolver is configured", async () => {
  const unconfigured = await createHarness();
  try {
    expect((await post({ "x-tenant-id": tenantId }, body, unconfigured)).status).toBe(401);
  } finally {
    await unconfigured.db.drop();
  }
});

it("matches cart metafields and catalog inventory, resolving metadata at both levels", async () => {
  const headers = { authorization: "Bearer storefront:" + tenantId };
  const request = (color: string, inventoryQuantity: number | null) => {
    // Inventory is the host's data, never the shopper's.
    h.hostPort.upsertCatalogVariant({
      productId: "accessory",
      variantId: "offer",
      title: "Accessory",
      priceCents: 200,
      currencyCode: "USD",
      available: true,
      inventoryQuantity,
    });
    const metafields = [
      { namespace: "details", key: "color", value: color, type: "single_line_text_field" },
    ];
    return post(headers, {
      rulesetId: "targeted",
      context: {
        cart: {
          ...context.cart,
          lines: [{ ...context.cart.lines[0], metafields, inventoryQuantity: 1 }],
        },
        metadata: { category: "travel" },
      },
    });
  };
  const copyOverride = { heading: "For travel", badge: "USD" };
  expect(await (await request("blue", 2)).json()).toMatchObject({
    matchedRuleIds: ["match"],
    copyOverride,
    candidates: [{ variantId: "offer", copyOverride }],
  });
  for (const response of [
    await request("red", 2),
    await request("blue", 1),
    await request("blue", null),
  ]) {
    expect(await response.json()).toEqual({
      rulesetId: "targeted",
      matchedRuleIds: [],
      candidates: [],
    });
  }
});

it("ignores caller-supplied catalog data and marks every offers response private, no-store", async () => {
  const headers = { authorization: "Bearer storefront:" + tenantId };
  const noStore = "private, no-store";
  h.hostPort.upsertCatalogVariant({
    productId: "accessory",
    variantId: "offer",
    title: "Accessory",
    priceCents: 200,
    currencyCode: "USD",
    available: true,
    inventoryQuantity: 1,
  });
  const spoofed = {
    productId: "accessory",
    variantId: "offer",
    priceCents: 200,
    collectionIds: [],
    available: true,
    inventoryQuantity: 500,
  };
  const metafields = [
    { namespace: "details", key: "color", value: "blue", type: "single_line_text_field" },
  ];
  const response = await post(headers, {
    rulesetId: "targeted",
    context: {
      cart: {
        ...context.cart,
        lines: [{ ...context.cart.lines[0], metafields, inventoryQuantity: 1 }],
      },
      catalog: [spoofed],
      metadata: { category: "travel" },
    },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe(noStore);
  // The host says only 1 is in stock, so the shopper's claim of 500 cannot satisfy `min: 2`.
  expect(await response.json()).toEqual({
    rulesetId: "targeted",
    matchedRuleIds: [],
    candidates: [],
  });

  expect((await post(headers, body)).headers.get("cache-control")).toBe(noStore);
  expect((await post({}, body)).status).toBe(401);
  expect((await post({}, body)).headers.get("cache-control")).toBe(noStore);
  expect((await post(headers, { rulesetId: "related" })).status).toBe(400);
  expect((await post(headers, { rulesetId: "related" })).headers.get("cache-control")).toBe(
    noStore,
  );
  const missing = await post(headers, { ...body, rulesetId: "nope" });
  expect(missing.status).toBe(404);
  expect(missing.headers.get("cache-control")).toBe(noStore);
  const forbidden = await post({ ...headers, "x-tenant-id": randomUUID() });
  expect(forbidden.status).toBe(403);
  expect(forbidden.headers.get("cache-control")).toBe(noStore);
});

it("rejects unbounded product signals and unsafe metadata on both evaluation routes", async () => {
  const headers = { authorization: "Bearer storefront:" + tenantId };
  const invalid = [
    { metadata: { ["__proto__"]: "bad" } },
    { metadata: { constructor: "bad" } },
    { metadata: { prototype: "bad" } },
    { metadata: { bad: "buyer@example.com" } },
    { metadata: { api_secret: "unsafe" } },
    { metadata: { "invalid key": "bad" } },
    { metadata: { large: "x".repeat(257) } },
    { metadata: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [i, "x"])) },
    {
      line: {
        metafields: Array.from({ length: 51 }, () => ({
          namespace: "details",
          key: "color",
          value: "red",
        })),
      },
    },
    { line: { inventoryQuantity: -1 } },
  ];
  for (const { metadata, line } of invalid) {
    const lines = [{ ...context.cart.lines[0], ...line }];
    const cart = { ...context.cart, lines };
    expect((await post(headers, { ...body, context: { cart, metadata } })).status).toBe(400);
    const render = await h.signedPost("/v1/checkout-blocks/render", {
      tenantId,
      slot: "checkout",
      cartToken: "test",
      cartLines: lines,
      subtotalCents: 100,
      countryCode: "US",
      currencyCode: "USD",
      metadata,
    });
    expect(render.status).toBe(400);
  }
});

const inventoryRule = (
  id: string,
  variantIds: string[] | undefined,
  min: number,
  offer: string,
) => ({
  id,
  match: "all",
  conditions: [{ type: "inventory_level", ...(variantIds ? { variantIds } : {}), min }],
  action: staticOffer(offer),
});

it("answers identically from the production host port and the in-memory one for inventory rules", async () => {
  const rules = [inventoryRule("stocked", ["kit-v1"], 2, "kit-offer")];
  const kit = await hostKitHarness((_query, ids) =>
    ids.map((id) => ({
      id,
      title: "Default Title",
      price: "2.00",
      availableForSale: true,
      inventoryQuantity: 5,
      product: { id: "kit-p1", title: "Kit", collections: { nodes: [{ id: "col_featured" }] } },
    })),
  );
  try {
    await addRuleset(kit.server, kit.tenant, "stock", rules);
    await addRuleset(h, tenantId, "stock-memory", rules);
    h.hostPort.upsertCatalogVariant(
      stocked("kit-v1", 5, { productId: "kit-p1", collectionIds: ["col_stocked"] }),
    );
    const request = { context: { cart: cartOf(cartLine()) } };
    const fromKit = await post(bearer(kit.tenant), { ...request, rulesetId: "stock" }, kit.server);
    const fromMemory = await post(bearer(tenantId), { ...request, rulesetId: "stock-memory" });
    const expected = {
      matchedRuleIds: ["stocked"],
      candidates: [expect.objectContaining({ variantId: "kit-offer" })],
    };
    expect(await fromKit.json()).toMatchObject({ rulesetId: "stock", ...expected });
    expect(await fromMemory.json()).toMatchObject({ rulesetId: "stock-memory", ...expected });
    expect(kit.queries[0]).toContain("inventoryQuantity");
    expect(kit.queries[0]).toContain("collections(first: 10)");
  } finally {
    await kit.server.db.drop();
  }
});

it("builds collection_filter candidates from host data only, in memory and through the production port", async () => {
  const rules = [
    {
      id: "featured",
      match: "all",
      conditions: [],
      action: { type: "collection_filter", collectionId: "col_featured", sortBy: "price_asc" },
    },
  ];
  const forged = {
    productId: "forged-p",
    variantId: "forged-v",
    priceCents: 1,
    collectionIds: ["col_featured"],
    available: true,
  };
  const shopperContext = { cart: cartOf(cartLine()), catalog: [forged] };

  await addRuleset(h, tenantId, "featured", rules);
  h.hostPort.upsertCatalogVariant(
    stocked("pricey", 1, { priceCents: 900, collectionIds: ["col_featured"] }),
  );
  h.hostPort.upsertCatalogVariant(
    stocked("cheap", 1, { priceCents: 300, collectionIds: ["col_featured"] }),
  );
  h.hostPort.upsertCatalogVariant(stocked("elsewhere", 1, { collectionIds: ["col_other"] }));
  expect(
    await candidateIds(
      await post(bearer(tenantId), { rulesetId: "featured", context: shopperContext }),
    ),
  ).toEqual(["cheap", "pricey"]);

  const kit = await hostKitHarness((query) =>
    query.includes("on Collection")
      ? [
          {
            id: "col_featured",
            products: {
              nodes: [
                {
                  id: "kit-p",
                  title: "Kit",
                  collections: { nodes: [{ id: "col_other" }] },
                  variants: {
                    nodes: [listing("kit-pricey", "9.00"), listing("kit-cheap", "3.00")],
                  },
                },
              ],
            },
          },
        ]
      : [],
  );
  try {
    await addRuleset(kit.server, kit.tenant, "featured", rules);
    expect(
      await candidateIds(
        await post(
          bearer(kit.tenant),
          { rulesetId: "featured", context: shopperContext },
          kit.server,
        ),
      ),
    ).toEqual(["kit-cheap", "kit-pricey"]);
  } finally {
    await kit.server.db.drop();
  }
});

it("expands product-typed metafield references into host variants, skipping unavailable ones", async () => {
  const rules = [
    {
      id: "referenced",
      match: "all",
      conditions: [],
      action: {
        type: "metafield_references",
        namespace: "related",
        key: "products",
        referenceType: "product",
      },
    },
  ];
  const metafields = [
    {
      namespace: "related",
      key: "products",
      value: JSON.stringify(["ref-product"]),
      type: "json",
    },
  ];
  const cart = cartOf(cartLine({ metafields }));
  const request = { rulesetId: "referenced", context: { cart } };

  await addRuleset(h, tenantId, "referenced", rules);
  h.hostPort.upsertCatalogVariant(stocked("ref-in-stock", 3, { productId: "ref-product" }));
  h.hostPort.upsertCatalogVariant(
    stocked("ref-sold-out", 0, { productId: "ref-product", available: false }),
  );
  expect(await candidateIds(await post(bearer(tenantId), request))).toEqual(["ref-in-stock"]);
  expect(h.hostPort.productCalls.at(-1)?.productIds).toEqual(["ref-product"]);

  const kit = await hostKitHarness((query) =>
    query.includes("on Product")
      ? [
          {
            id: "ref-product",
            title: "Referenced",
            collections: { nodes: [] },
            variants: {
              nodes: [
                { id: "kit-ref-ok", title: "A", price: "1.00", availableForSale: true },
                { id: "kit-ref-out", title: "B", price: "1.00", availableForSale: false },
              ],
            },
          },
        ]
      : [],
  );
  try {
    await addRuleset(kit.server, kit.tenant, "referenced", rules);
    expect(await candidateIds(await post(bearer(kit.tenant), request, kit.server))).toEqual([
      "kit-ref-ok",
    ]);
  } finally {
    await kit.server.db.drop();
  }
});

it("takes cart-line inventory from the host, never from the shopper's claim", async () => {
  await addRuleset(h, tenantId, "line-stock", [inventoryRule("line", undefined, 2, "line-offer")]);
  const ask = async (hostQuantity: number | null, claimed: number) => {
    h.hostPort.upsertCatalogVariant(stocked("line-v", hostQuantity));
    const response = await post(bearer(tenantId), {
      rulesetId: "line-stock",
      context: { cart: cartOf(cartLine({ variantId: "line-v", inventoryQuantity: claimed })) },
    });
    return ((await response.json()) as { matchedRuleIds: string[] }).matchedRuleIds;
  };
  expect(await ask(1, 500)).toEqual([]);
  expect(await ask(null, 500)).toEqual([]);
  expect(await ask(5, 0)).toEqual(["line"]);
});

it("keeps unrelated static_variants ids from starving inventory ids, in either rule order", async () => {
  const decoy = {
    id: "decoy",
    match: "all",
    conditions: [{ type: "cart_contains_product", operator: "all", productIds: ["absent"] }],
    action: {
      type: "static_variants",
      variantIds: Array.from({ length: 200 }, (_, i) => `decoy-${i}`),
    },
  };
  const real = inventoryRule("real", ["starved-v"], 2, "starved-offer");
  h.hostPort.upsertCatalogVariant(stocked("starved-v", 9));
  for (const [key, rules] of [
    ["decoy-first", [decoy, real]],
    ["decoy-last", [real, decoy]],
  ] as const) {
    await addRuleset(h, tenantId, key, rules);
    const response = await post(bearer(tenantId), {
      rulesetId: key,
      context: { cart: cartOf(cartLine()) },
    });
    expect(await response.json()).toMatchObject({
      matchedRuleIds: ["real"],
      candidates: [expect.objectContaining({ variantId: "starved-offer" })],
    });
    expect(h.hostPort.catalogCalls.at(-1)?.variantIds).toEqual(["starved-v"]);
  }
});

it("spends the 200-variant budget on inventory ids in rule-priority order", async () => {
  await addRuleset(h, tenantId, "budget", [
    { ...inventoryRule("late", numbered("late"), 1, "late-offer"), priority: 5 },
    { ...inventoryRule("early", numbered("early"), 1, "early-offer"), priority: -5 },
  ]);
  await post(bearer(tenantId), { rulesetId: "budget", context: { cart: cartOf(cartLine()) } });
  expect(h.hostPort.catalogCalls.at(-1)?.variantIds).toEqual([
    ...numbered("early"),
    ...numbered("late").slice(0, 50),
  ]);
});

it("lets a primary rule keep its slot over the fallback at the 200-variant cap, and skips expansions when inventory fills it", async () => {
  const inventoryIds = Array.from({ length: 199 }, (_, i) => `cap-inv-${i}`);
  for (const id of inventoryIds) h.hostPort.upsertCatalogVariant(stocked(id, 5));
  h.hostPort.upsertCatalogVariant(stocked("cap-primary", 3, { productId: "cap-product" }));
  h.hostPort.upsertCatalogVariant(
    stocked("cap-fallback", 3, { productId: "cap-fb-product", collectionIds: ["cap_col"] }),
  );
  const primary = {
    id: "primary",
    match: "all",
    conditions: [],
    action: {
      type: "metafield_references",
      namespace: "related",
      key: "products",
      referenceType: "product",
    },
  };
  const metafields = [
    { namespace: "related", key: "products", value: JSON.stringify(["cap-product"]), type: "json" },
  ];
  const request = (rulesetId: string) => ({
    rulesetId,
    context: { cart: cartOf(cartLine({ metafields })) },
  });
  await addRuleset(
    h,
    tenantId,
    "cap-tight",
    [inventoryRule("inv", inventoryIds, 99, "inv-offer"), primary],
    { fallbackAction: { type: "collection_filter", collectionId: "cap_col" } },
  );
  expect(await candidateIds(await post(bearer(tenantId), request("cap-tight")))).toEqual([
    "cap-primary",
  ]);

  const full = Array.from({ length: 200 }, (_, i) => `cap-full-${i}`);
  await addRuleset(h, tenantId, "cap-full", [inventoryRule("inv", full, 1, "inv-offer"), primary], {
    fallbackAction: { type: "collection_filter", collectionId: "cap_col" },
  });
  const collections = h.hostPort.collectionCalls.length;
  const products = h.hostPort.productCalls.length;
  await post(bearer(tenantId), request("cap-full"));
  expect(h.hostPort.collectionCalls).toHaveLength(collections);
  expect(h.hostPort.productCalls).toHaveLength(products);
  expect(h.hostPort.catalogCalls.at(-1)?.variantIds).toEqual(full);
});

it("returns an eligible 11th variant of a product, in memory and through the production port", async () => {
  const rules = [
    {
      id: "big",
      match: "all",
      conditions: [],
      action: { type: "collection_filter", collectionId: "col_big" },
    },
  ];
  await addRuleset(h, tenantId, "big", rules);
  for (let i = 1; i <= 11; i++) {
    h.hostPort.upsertCatalogVariant(
      stocked(`big-${i}`, 1, {
        productId: "big-p",
        available: i === 11,
        collectionIds: ["col_big"],
      }),
    );
  }
  const request = { rulesetId: "big", context: { cart: cartOf(cartLine()) } };
  expect(await candidateIds(await post(bearer(tenantId), request))).toEqual(["big-11"]);

  const kit = await hostKitHarness((query) =>
    query.includes("on Collection")
      ? [
          {
            id: "col_big",
            products: {
              nodes: [
                {
                  id: "kit-big",
                  title: "Big",
                  variants: {
                    nodes: Array.from({ length: 11 }, (_, i) => ({
                      ...listing(`kit-big-${i + 1}`, "1.00"),
                      availableForSale: i + 1 === 11,
                    })),
                  },
                },
              ],
            },
          },
        ]
      : [],
  );
  try {
    await addRuleset(kit.server, kit.tenant, "big", rules);
    expect(await candidateIds(await post(bearer(kit.tenant), request, kit.server))).toEqual([
      "kit-big-11",
    ]);
  } finally {
    await kit.server.db.drop();
  }
});

it("keeps the host's collection order for sortBy manual, in memory and through the production port", async () => {
  const rules = [
    {
      id: "manual",
      match: "all",
      conditions: [],
      action: { type: "collection_filter", collectionId: "col_manual", sortBy: "manual" },
    },
  ];
  const request = { rulesetId: "manual", context: { cart: cartOf(cartLine()) } };
  await addRuleset(h, tenantId, "manual", rules);
  h.hostPort.upsertCatalogVariant(stocked("z", 1, { collectionIds: ["col_manual"] }));
  h.hostPort.upsertCatalogVariant(stocked("a", 1, { collectionIds: ["col_manual"] }));
  expect(await candidateIds(await post(bearer(tenantId), request))).toEqual(["z", "a"]);

  const kit = await hostKitHarness((query) =>
    query.includes("on Collection")
      ? [
          {
            id: "col_manual",
            products: {
              nodes: [
                {
                  id: "manual-p",
                  title: "M",
                  variants: { nodes: [listing("z", "1.00"), listing("a", "1.00")] },
                },
              ],
            },
          },
        ]
      : [],
  );
  try {
    await addRuleset(kit.server, kit.tenant, "manual", rules);
    expect(await candidateIds(await post(bearer(kit.tenant), request, kit.server))).toEqual([
      "z",
      "a",
    ]);
  } finally {
    await kit.server.db.drop();
  }
});

it("treats an oversold host quantity as unknown instead of failing the request", async () => {
  await addRuleset(h, tenantId, "oversold", [inventoryRule("stock", ["oversold-v"], 0, "o-offer")]);
  h.hostPort.upsertCatalogVariant(stocked("oversold-v", -1));
  const response = await post(bearer(tenantId), {
    rulesetId: "oversold",
    context: { cart: cartOf(cartLine()) },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe(NO_STORE);
  expect(await response.json()).toEqual({
    rulesetId: "oversold",
    matchedRuleIds: [],
    candidates: [],
  });
});

it("marks 413 and 500 offers responses private, no-store", async () => {
  const tooLarge = await post(bearer(tenantId), "x".repeat(MAX_SIGNED_BODY_BYTES));
  expect(tooLarge.status).toBe(413);
  expect(tooLarge.headers.get("cache-control")).toBe(NO_STORE);

  const broken = await createHarness({
    resolveStorefrontSession: () => {
      throw new Error("session store down");
    },
  });
  try {
    const failed = await post(bearer(tenantId), body, broken);
    expect(failed.status).toBe(500);
    expect(failed.headers.get("cache-control")).toBe(NO_STORE);
    expect(await failed.json()).toEqual({ error: "internal_error" });
  } finally {
    await broken.db.drop();
  }
});

it("hydrates past unavailable variants for collection_filter limit 1 (limit is post-filter)", async () => {
  await addRuleset(h, tenantId, "limit-post", [
    {
      id: "lim",
      match: "all",
      conditions: [],
      action: { type: "collection_filter", collectionId: "col_lim", limit: 1 },
    },
  ]);
  for (let i = 1; i <= 11; i++) {
    h.hostPort.upsertCatalogVariant(
      stocked(`lim-${i}`, 1, {
        productId: `lim-p${i}`,
        available: i === 11,
        collectionIds: ["col_lim"],
      }),
    );
  }
  expect(
    await candidateIds(
      await post(bearer(tenantId), {
        rulesetId: "limit-post",
        context: { cart: cartOf(cartLine()) },
      }),
    ),
  ).toEqual(["lim-11"]);
  expect(h.hostPort.collectionCalls.at(-1)?.limitPerCollection).toBe(50);
});

it("gives the primary collection_filter the last slot when an inventory variant overlaps its collection", async () => {
  const inventoryIds = [...Array.from({ length: 198 }, (_, i) => `ov-inv-${i}`), "ov-z"];
  for (const id of inventoryIds.slice(0, 198)) h.hostPort.upsertCatalogVariant(stocked(id, 5));
  h.hostPort.upsertCatalogVariant(
    stocked("ov-z", 5, { available: false, productId: "ov-pz", collectionIds: ["ov_c"] }),
  );
  h.hostPort.upsertCatalogVariant(
    stocked("ov-a", 3, { productId: "ov-pa", collectionIds: ["ov_c"] }),
  );
  h.hostPort.upsertCatalogVariant(stocked("ov-fb", 3, { productId: "ov-fb-p" }));
  await addRuleset(
    h,
    tenantId,
    "overlap",
    [
      inventoryRule("inv", inventoryIds, 1, "inv-offer"),
      {
        id: "prim",
        match: "all",
        conditions: [],
        action: { type: "collection_filter", collectionId: "ov_c" },
      },
    ],
    {
      fallbackAction: {
        type: "metafield_references",
        namespace: "related",
        key: "variants",
        referenceType: "variant",
      },
    },
  );
  const metafields = [
    { namespace: "related", key: "variants", value: JSON.stringify(["ov-fb"]), type: "json" },
  ];
  const ids = await candidateIds(
    await post(bearer(tenantId), {
      rulesetId: "overlap",
      context: { cart: cartOf(cartLine({ metafields })) },
    }),
  );
  expect(ids).toContain("ov-a");
  expect(ids).not.toContain("ov-fb");
});

it("keeps collection manual order when the variant was first hydrated by inventory lookup without it", async () => {
  await addRuleset(h, tenantId, "merge-manual", [
    inventoryRule("inv", ["mm-z"], 0, "inv-offer"),
    {
      id: "man",
      match: "all",
      conditions: [{ type: "inventory_level", variantIds: ["nobody"], min: 100 }],
      action: staticOffer("never"),
    },
    {
      id: "col",
      match: "all",
      conditions: [],
      action: { type: "collection_filter", collectionId: "mm_c", sortBy: "manual" },
    },
  ]);
  h.hostPort.upsertCatalogVariant(stocked("mm-z", 1, { collectionIds: ["mm_c"] }));
  h.hostPort.upsertCatalogVariant(stocked("mm-a", 1, { collectionIds: ["mm_c"] }));
  const ids = await candidateIds(
    await post(bearer(tenantId), {
      rulesetId: "merge-manual",
      context: { cart: cartOf(cartLine()) },
    }),
  );
  expect(ids.filter((id) => id.startsWith("mm-"))).toEqual(["mm-z", "mm-a"]);
});
