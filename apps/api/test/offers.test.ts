import { randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MAX_SIGNED_BODY_BYTES } from "../src/app.ts";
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
beforeAll(async () => {
  h = await createHarness({
    resolveStorefrontSession: (req) => {
      const auth = req.headers.get("authorization");
      if (!auth?.startsWith("Bearer storefront:")) return null;
      return { tenantId: auth.slice("Bearer storefront:".length) };
    },
  });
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
  const definition = {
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
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      "insert into convert.rulesets(tenant_id,key,name,definition_json,enabled) values ($1,'targeted','Targeted',$2,true)",
      [tenantId, definition],
    );
  });
  const headers = { authorization: "Bearer storefront:" + tenantId };
  const request = (color: string, inventoryQuantity: number | null) => {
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
        catalog: [
          {
            productId: "accessory",
            variantId: "offer",
            priceCents: 200,
            collectionIds: [],
            available: true,
            inventoryQuantity,
            metafields,
          },
        ],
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
