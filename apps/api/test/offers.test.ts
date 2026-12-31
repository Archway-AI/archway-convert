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
      "insert into convert.rulesets(workspace_id,key,name,definition_json,enabled) values ($1,$2,$2,$3,true)",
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
        `insert into convert.rulesets(workspace_id,key,name,definition_json,enabled) values ($1,'related','Related',$2,true),($1,'disabled','Disabled',$2,false)`,
        [id, definition],
      );
      await client.query(
        `insert into convert.copurchase_edges(workspace_id,source_product_id,target_product_id,target_variant_id,cooccurrence_count,support,confidence) values ($1,'p','q',$2,10,0.2,0.5)`,
        [id, id === tenantId ? "live" : "foreign"],
      );
      if (id === paused)
        await client.query("update convert.tenants set status='paused' where workspace_id=$1", [
          id,
        ]);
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

it("omits Smart Cart fields when no cart blocks exist, and projects hydrated tiers, cross-sell, add-on, and candidate metadata when configured", async () => {
  // Without cart blocks on the default tenant, Smart Cart fields are omitted.
  const withoutBlocks = await (
    await post(bearer(tenantId), { rulesetId: "related", context })
  ).json();
  for (const field of [
    "tiers",
    "addOn",
    "noteEnabled",
    "crossSellHeading",
    "crossSellCtaLabel",
    "crossSellMaxItems",
    "excludedVariantIds",
  ]) {
    expect(withoutBlocks).not.toHaveProperty(field);
  }

  // Provision a fresh tenant with Smart Cart progress bar, cross-sell, and conditional add-ons.
  const scTenant = await h.provisionTenant("smart-cart", false);
  await addRuleset(h, scTenant, "cart_rec", [
    {
      id: "r_col",
      match: "all",
      conditions: [],
      action: { type: "collection_filter", collectionId: "col_sc", limit: 1 },
    },
    {
      id: "r_static",
      match: "all",
      conditions: [],
      action: { type: "static_variants", variantIds: ["sc-static-1"] },
    },
  ]);

  await withTenantTransaction(h.db.pool, scTenant, async (client) => {
    const blocks = [
      {
        key: "sc_progress",
        surface: "cart",
        slot: "drawer",
        blockType: "smart_cart_progress_bar",
        displayOrder: 0,
        enabled: true,
        currencyCode: "USD",
        excludedVariantIds: ["sc-gift-1"],
        tiers: [
          {
            thresholdCents: 10000,
            rewardType: "free_gift",
            label: "Free Tote",
            completedLabel: "Tote unlocked!",
            giftVariantId: "sc-gift-1",
          },
          {
            thresholdCents: 5000,
            rewardType: "free_shipping",
            label: "Free Shipping",
            completedLabel: "Free shipping unlocked",
          },
          {
            thresholdCents: 15000,
            rewardType: "percent_discount",
            label: "10% Off",
            discountPercent: 10,
          },
        ],
      },
      {
        key: "sc_cross_other",
        surface: "cart",
        slot: "drawer",
        blockType: "smart_cart_cross_sell",
        rulesetKey: "other_ruleset",
        displayOrder: 1,
        enabled: true,
        heading: "Other Heading",
        maxItems: 2,
        ctaLabel: "Quick add",
      },
      {
        key: "sc_cross_match",
        surface: "cart",
        slot: "drawer",
        blockType: "smart_cart_cross_sell",
        rulesetKey: "cart_rec",
        displayOrder: 2,
        enabled: true,
        heading: "Complete your kit",
        maxItems: 4,
        ctaLabel: "Add to bag",
      },
      {
        key: "sc_addon_unavailable",
        surface: "cart",
        slot: "drawer",
        blockType: "smart_cart_addon",
        displayOrder: 3,
        enabled: true,
        requiredProductIds: ["prod-anchor"],
        heading: "Sold Out Protection",
        variantId: "sc-addon-soldout",
        defaultEnabled: false,
        customAttributes: [],
      },
      {
        key: "sc_addon_vip",
        surface: "cart",
        slot: "drawer",
        blockType: "smart_cart_addon",
        displayOrder: 4,
        enabled: true,
        requiredProductIds: ["prod-anchor"],
        requiredTags: ["vip"],
        heading: "Priority Gift Wrap",
        description: "Hand-wrapped with gift card",
        variantId: "sc-addon-wrap",
        ctaLabel: "Include wrap",
        defaultEnabled: true,
        customAttributes: [{ key: "wrap_style", value: "gold" }],
      },
    ];
    for (const block of blocks) {
      await client.query(
        `insert into convert.blocks
           (workspace_id, key, surface, slot, block_type, ruleset_key, display_order, enabled, config_json)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          scTenant,
          block.key,
          block.surface,
          block.slot,
          block.blockType,
          "rulesetKey" in block ? block.rulesetKey : null,
          block.displayOrder,
          block.enabled,
          block,
        ],
      );
    }
  });

  h.hostPort.upsertCatalogVariant(
    stocked("sc-col-1", 5, {
      productId: "sc-p-col",
      title: "Bottle - Slate",
      variantTitle: "Slate",
      priceCents: 3200,
      imageUrl: "https://cdn.shopify.com/s/files/1/bottle.jpg",
      collectionIds: ["col_sc"],
    }),
  );
  h.hostPort.upsertCatalogVariant(
    stocked("sc-static-1", 5, {
      productId: "sc-p-static",
      title: "Lid - Black",
      variantTitle: "Black",
      priceCents: 1200,
      imageUrl: "https://cdn.shopify.com/s/files/1/lid.jpg",
    }),
  );
  h.hostPort.upsertCatalogVariant(
    stocked("sc-gift-1", 10, {
      productId: "sc-p-gift",
      title: "Canvas Tote",
      priceCents: 0,
      imageUrl: "https://cdn.shopify.com/s/files/1/tote.jpg",
    }),
  );
  h.hostPort.upsertCatalogVariant(
    stocked("sc-addon-soldout", 0, {
      productId: "sc-p-addon-0",
      title: "Protection",
      priceCents: 499,
      available: false,
    }),
  );
  h.hostPort.upsertCatalogVariant(
    stocked("sc-addon-wrap", 20, {
      productId: "sc-p-addon-1",
      title: "Gift Wrap",
      priceCents: 650,
      imageUrl: "https://cdn.shopify.com/s/files/1/wrap.jpg",
      available: true,
    }),
  );

  const callsBefore = h.hostPort.catalogCalls.length;
  const matchedRes = await post(bearer(scTenant), {
    rulesetId: "cart_rec",
    context: {
      cart: cartOf(cartLine({ productId: "prod-anchor", variantId: "v-anchor" })),
      customer: { tags: ["vip"] },
    },
  });
  expect(matchedRes.status).toBe(200);
  const matchedBody = await matchedRes.json();

  // Only missing IDs (not sc-col-1, which collection hydration already resolved) were fetched in ONE batch.
  const extraCalls = h.hostPort.catalogCalls.slice(callsBefore);
  expect(extraCalls).toHaveLength(1);
  expect(extraCalls[0]!.variantIds).toEqual([
    "sc-static-1",
    "sc-gift-1",
    "sc-addon-soldout",
    "sc-addon-wrap",
  ]);

  expect(matchedBody).toMatchObject({
    rulesetId: "cart_rec",
    crossSellHeading: "Complete your kit",
    crossSellCtaLabel: "Add to bag",
    crossSellMaxItems: 4,
    excludedVariantIds: ["sc-gift-1"],
    noteEnabled: true,
    tiers: [
      {
        thresholdCents: 5000,
        rewardType: "free_shipping",
        label: "Free Shipping",
        completedLabel: "Free shipping unlocked",
      },
      {
        thresholdCents: 10000,
        rewardType: "free_gift",
        label: "Free Tote",
        completedLabel: "Tote unlocked!",
        giftVariantId: "sc-gift-1",
        giftTitle: "Canvas Tote",
        giftImageUrl: "https://cdn.shopify.com/s/files/1/tote.jpg",
      },
      {
        thresholdCents: 15000,
        rewardType: "percent_discount",
        label: "10% Off",
        discountPercent: 10,
      },
    ],
    addOn: {
      variantId: "sc-addon-wrap",
      title: "Priority Gift Wrap",
      description: "Hand-wrapped with gift card",
      priceCents: 650,
      currencyCode: "USD",
      imageUrl: "https://cdn.shopify.com/s/files/1/wrap.jpg",
      ctaLabel: "Include wrap",
      defaultEnabled: true,
      properties: { wrap_style: "gold" },
    },
    candidates: [
      expect.objectContaining({
        variantId: "sc-col-1",
        title: "Bottle - Slate",
        variantTitle: "Slate",
        priceCents: 3200,
        currencyCode: "USD",
        imageUrl: "https://cdn.shopify.com/s/files/1/bottle.jpg",
        available: true,
      }),
      expect.objectContaining({
        variantId: "sc-static-1",
        title: "Lid - Black",
        variantTitle: "Black",
        priceCents: 1200,
        currencyCode: "USD",
        imageUrl: "https://cdn.shopify.com/s/files/1/lid.jpg",
        available: true,
      }),
    ],
  });

  // Ineligible cart (missing required product or tag) omits addOn (fail-closed).
  const ineligibleRes = await post(bearer(scTenant), {
    rulesetId: "cart_rec",
    context: {
      cart: cartOf(cartLine({ productId: "other-product", variantId: "v-other" })),
    },
  });
  expect(ineligibleRes.status).toBe(200);
  expect(await ineligibleRes.json()).not.toHaveProperty("addOn");
});

it("fails open on Smart Cart /v1/offers when the hostPort is unbound", async () => {
  const { HostPortError } = await import("@archwayai/convert-host");
  const unbound = await createHarness({
    resolveStorefrontSession: storefrontSession,
    hostPort: {
      async writeOrderMetafield() {
        return { status: "failed", reason: "no_token" };
      },
      async resolveCatalogVariants() {
        throw new HostPortError("no_token");
      },
      async confirmOrderOwnership() {
        return "unavailable";
      },
      async emitAnalyticsEvent() {
        throw new HostPortError("refused");
      },
    },
  });
  try {
    const id = await unbound.provisionTenant("unbound-sc", false);
    await addRuleset(unbound, id, "sc_static", [
      { id: "r1", match: "all", conditions: [], action: staticOffer("v-unbound") },
    ]);
    await withTenantTransaction(unbound.db.pool, id, async (client) => {
      await client.query(
        `insert into convert.blocks
           (workspace_id, key, surface, slot, block_type, display_order, enabled, config_json)
         values ($1, 'sc_addon', 'cart', 'drawer', 'smart_cart_addon', 0, true, $2)`,
        [
          id,
          {
            key: "sc_addon",
            surface: "cart",
            slot: "drawer",
            blockType: "smart_cart_addon",
            displayOrder: 0,
            enabled: true,
            heading: "Shipping Protection",
            variantId: "v-prot",
            defaultEnabled: false,
            customAttributes: [],
          },
        ],
      );
    });
    const res = await post(
      bearer(id),
      { rulesetId: "sc_static", context: { cart: cartOf(cartLine()) } },
      unbound,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      rulesetId: "sc_static",
      noteEnabled: true,
      addOn: { variantId: "v-prot", title: "Shipping Protection", defaultEnabled: false },
      candidates: [expect.objectContaining({ variantId: "v-unbound" })],
    });
  } finally {
    await unbound.db.drop();
  }
});

it("matches numeric storefront IDs and GID bridge variants on Smart Cart add-ons, gifts, candidates, and emits tiersCurrencyCode/excludedTags", async () => {
  await addRuleset(h, tenantId, "sc_gid_mix", [
    { id: "r1", match: "all", conditions: [], action: staticOffer("888") },
  ]);
  h.hostPort.upsertCatalogVariant({
    variantId: "gid://shopify/ProductVariant/888",
    productId: "gid://shopify/Product/88",
    title: "Wool Socks",
    priceCents: 1400,
    currencyCode: "USD",
    available: true,
    imageUrl: "https://cdn.example.com/socks.jpg",
  });
  h.hostPort.upsertCatalogVariant({
    variantId: "gid://shopify/ProductVariant/777",
    productId: "gid://shopify/Product/77",
    title: "Gift Wrap",
    priceCents: 500,
    currencyCode: "USD",
    available: false,
  });
  h.hostPort.upsertCatalogVariant({
    variantId: "gid://shopify/ProductVariant/778",
    productId: "gid://shopify/Product/78",
    title: "Shipping Protection",
    priceCents: 350,
    currencyCode: "USD",
    available: true,
  });
  h.hostPort.upsertCatalogVariant({
    variantId: "gid://shopify/ProductVariant/901",
    productId: "gid://shopify/Product/90",
    title: "Canvas Tote",
    priceCents: 0,
    currencyCode: "USD",
    available: true,
    imageUrl: "https://cdn.example.com/tote.jpg",
  });

  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(`delete from convert.blocks where workspace_id = $1 and surface = 'cart'`, [
      tenantId,
    ]);
    await client.query(
      `insert into convert.blocks (workspace_id, key, surface, slot, block_type, display_order, enabled, config_json)
       values
         ($1, 'pb_gid', 'cart', 'drawer', 'smart_cart_progress_bar', 0, true, $2),
         ($1, 'ao_oos', 'cart', 'drawer', 'smart_cart_addon', 1, true, $3),
         ($1, 'ao_ok', 'cart', 'drawer', 'smart_cart_addon', 2, true, $4)`,
      [
        tenantId,
        {
          key: "pb_gid",
          surface: "cart",
          slot: "drawer",
          blockType: "smart_cart_progress_bar",
          displayOrder: 0,
          enabled: true,
          currencyCode: "USD",
          excludedVariantIds: ["gid://shopify/ProductVariant/200"],
          excludedTags: ["gift-card"],
          tiers: [
            {
              thresholdCents: 5000,
              rewardType: "free_gift",
              label: "Free tote",
              giftVariantId: "901",
            },
          ],
        },
        {
          key: "ao_oos",
          surface: "cart",
          slot: "drawer",
          blockType: "smart_cart_addon",
          displayOrder: 1,
          enabled: true,
          heading: "Sold Out Wrap",
          variantId: "777",
          requiredVariantIds: ["gid://shopify/ProductVariant/100"],
          defaultEnabled: false,
          customAttributes: [],
        },
        {
          key: "ao_ok",
          surface: "cart",
          slot: "drawer",
          blockType: "smart_cart_addon",
          displayOrder: 2,
          enabled: true,
          heading: "Shipping Protection",
          variantId: "778",
          requiredProductIds: ["gid://shopify/Product/10"],
          defaultEnabled: false,
          customAttributes: [],
        },
      ],
    );
  });

  // Storefront sends numeric IDs ("100", "10") while config has GIDs and bridge returns GIDs.
  const res = await post(bearer(tenantId), {
    rulesetId: "sc_gid_mix",
    context: {
      cart: {
        ...cartOf(
          cartLine({ lineId: "l1", productId: "10", variantId: "100", unitPriceCents: 3000 }),
        ),
        subtotalCents: 3000,
      },
    },
  });
  expect(res.status).toBe(200);
  const payload = (await res.json()) as {
    tiersCurrencyCode?: string;
    excludedTags?: string[];
    tiers?: Array<Record<string, unknown>>;
    addOn?: Record<string, unknown>;
    candidates?: Array<Record<string, unknown>>;
  };
  expect(payload.tiersCurrencyCode).toBe("USD");
  expect(payload.excludedTags).toEqual(["gift-card"]);
  expect(payload.tiers?.[0]).toMatchObject({
    giftVariantId: "901",
    giftTitle: "Canvas Tote",
    giftImageUrl: "https://cdn.example.com/tote.jpg",
  });
  // Sold-out add-on 777 is filtered out (matched via canonical GID); eligible add-on 778 matches numeric product "10" against GID requiredProductIds!
  expect(payload.addOn).toMatchObject({
    variantId: "778",
    title: "Shipping Protection",
    priceCents: 350,
  });
  expect(payload.candidates?.[0]).toMatchObject({
    variantId: "888",
    title: "Wool Socks",
    priceCents: 1400,
    imageUrl: "https://cdn.example.com/socks.jpg",
  });
});
