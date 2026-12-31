import { createHmac, randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { OfferSchema } from "@archwayai/convert-post-purchase";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CheckoutBlocksResponseSchema } from "../src/contract.ts";
import { createHarness, type Harness, P, readSigned, V } from "./support/harness.ts";

let h: Harness;
const appSecret = randomUUID();
let tenantId: string;
const binding = {
  mode: "inherit_from_cart",
  requiredKeys: ["design", "finish"],
  optionalKeys: ["tone"],
  sourceStrategy: "trigger_line",
  missingPolicy: "hide",
  configuratorFlowKey: "customize",
} as const;
const design = { key: "design", value: "stripe" };
const finish = { key: "finish", value: "matte" };
const tone = { key: "tone", value: "warm" };
function line(n: number, attributes: { key: string; value: string }[]) {
  return {
    lineId: String(n),
    productId: P(n),
    variantId: V(n),
    quantity: 1,
    unitPriceCents: 100,
    attributes,
  };
}
const lines = [
  line(2, [{ key: "design", value: "other" }, finish]),
  line(1, [design, finish, tone, { key: "ignored", value: "hidden" }]),
];
const cart = { currencyCode: "USD", subtotalCents: 200, lines };
const slot = "thank_you_after_details";

beforeAll(async () => {
  h = await createHarness({
    resolveStorefrontSession: () => ({ tenantId }),
    shopifyApiKey: randomUUID(),
    shopifyAppSecret: new Secret(appSecret),
    postPurchaseSigningKey: new Secret(randomUUID()),
  });
  tenantId = await h.provisionTenant("bindings", false);
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
       values ($1, 'shopify', 'shopify', 'bindings.myshopify.com', '2026-10', 'active')`,
      [tenantId],
    );
    const definition = {
      id: "bound",
      name: "Bound",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r",
          match: "all",
          conditions: [{ type: "cart_contains_product", operator: "any", productIds: [P(1)] }],
          action: { type: "static_variants", variantIds: [V(4)], attributeBinding: binding },
        },
      ],
    };
    await client.query(
      "insert into convert.rulesets(workspace_id,key,name,definition_json) values ($1,'bound','Bound',$2)",
      [tenantId, definition],
    );
    await client.query(
      `insert into convert.survey_questions(workspace_id,key,prompt,options_json,question_type,target_product_ids,target_countries)
      values ($1,'rating','Recommend?', '[]','nps',$2,'{US}')`,
      [tenantId, [P(1)]],
    );
    for (const block of [
      {
        surface: "thank_you",
        slot,
        blockType: "upsell_offer",
        key: "bound",
        heading: "Add",
        maxItems: 1,
        ctaLabel: "Add",
        variantIds: [V(4)],
        attributeBinding: binding,
      },
      { surface: "thank_you", slot, blockType: "survey_card", key: "rating", surveyKey: "rating" },
      {
        surface: "post_purchase",
        slot: "purchase.checkout.post-purchase.render",
        blockType: "post_purchase_funnel",
        key: "funnel",
        steps: [{ stepKey: "one", variantId: V(4), heading: "Add", attributeBinding: binding }],
      },
    ]) {
      await client.query(
        "insert into convert.blocks(workspace_id,key,surface,slot,block_type,config_json) values ($1,$2,$3,$4,$5,$6)",
        [
          tenantId,
          block.key,
          block.surface,
          block.slot,
          block.blockType,
          { ...block, enabled: true },
        ],
      );
    }
  });
});
afterAll(async () => h.db.drop());

it("binds only the qualifying product and never combines incomplete lines", async () => {
  const offers = async (items: typeof lines) => {
    const response = await h.app.request("/v1/offers", {
      method: "POST",
      body: JSON.stringify({ rulesetId: "bound", context: { cart: { ...cart, lines: items } } }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await offers(lines)).toMatchObject({
    candidates: [
      {
        attributeBinding: binding,
        configuratorFlowKey: "customize",
        customAttributes: [design, finish, tone],
      },
    ],
  });
  expect(await offers([line(1, [design]), line(1, [finish])])).toMatchObject({ candidates: [] });
  expect(await offers([lines[0]!, line(1, [design])])).toMatchObject({ candidates: [] });
});

it("applies both survey targets and hides incomplete checkout offers", async () => {
  const render = async (countryCode: string, cartLines: typeof lines) => {
    const response = await h.signedPost("/v1/checkout-blocks/render", {
      tenantId,
      slot,
      countryCode,
      cartLines,
      triggerLineId: "1",
      cartToken: "test",
      currencyCode: "USD",
      subtotalCents: 200,
    });
    const data = CheckoutBlocksResponseSchema.parse(JSON.parse(await readSigned(response)));
    expect(data.failOpen).toBe(false);
    return data.blocks;
  };
  expect(await render("US", lines)).toMatchObject([
    {
      type: "upsell_offer",
      offers: [
        {
          attributeBinding: binding,
          configuratorFlowKey: "customize",
          customAttributes: [design, finish, tone],
        },
      ],
    },
    { type: "survey_card", questionType: "nps", options: [] },
  ]);
  expect(await render("CA", [line(1, [design])])).toEqual([]);
  expect(await render("US", [lines[0]!])).toEqual([]);
});

it("signs the inherited values and rejects tampering before a changeset is issued", async () => {
  const purchase = { tenantId, referenceId: randomUUID() };
  const render = async (items: typeof lines) =>
    JSON.parse(
      await readSigned(
        await h.signedPost("/v1/post-purchase/offer", {
          ...purchase,
          context: { cart: { ...cart, lines: items }, triggerLineId: "1" },
        }),
      ),
    ) as unknown;
  expect(await render([line(1, [design])])).toMatchObject({ decision: "complete" });
  const { offer } = z.object({ offer: OfferSchema }).parse(await render(lines));
  expect(offer).toMatchObject({
    attributeBinding: binding,
    configuratorFlowKey: "customize",
    customAttributes: [design, finish, tone],
  });
  const encoded = [
    { alg: "HS256" },
    {
      iss: "shopify",
      sub: purchase.referenceId,
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
      input_data: {
        initialPurchase: { referenceId: purchase.referenceId },
        shop: { domain: "bindings.myshopify.com" },
      },
    },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  const shopifyToken =
    encoded + "." + createHmac("sha256", appSecret).update(encoded).digest("base64url");
  const sign = (input: unknown) =>
    h.signedPost("/v1/post-purchase/sign-changeset", { ...purchase, offer: input, shopifyToken });
  expect((await sign(offer)).status).toBe(200);
  expect((await sign({ ...offer, customAttributes: [] })).status).toBe(403);
});

it("fails closed on empty requiredKeys, private keys, phone PII, and unrelated fallback_static", async () => {
  const { resolveOfferBinding } = await import("../src/offer-binding.ts");
  expect(
    resolveOfferBinding(lines, undefined, {
      attributeBinding: { mode: "inherit_from_cart", requiredKeys: [] },
    }),
  ).toBeNull();
  expect(
    resolveOfferBinding(lines, undefined, {
      attributeBinding: { mode: "requires_configuration" },
    }),
  ).toBeNull();
  expect(
    resolveOfferBinding([], undefined, {
      attributeBinding: {
        mode: "inherit_from_cart",
        requiredKeys: ["design"],
        missingPolicy: "fallback_static",
      },
      customAttributes: [{ key: "campaign", value: "spring" }],
    }),
  ).toBeNull();
  expect(
    resolveOfferBinding([line(1, [{ key: "design", value: "555-555-0100" }, finish])], undefined, {
      attributeBinding: binding,
    }),
  ).toBeNull();
});

it("judges the attribute cap on the merged list, inherited cart values included", async () => {
  const { bindingDropReason, resolveOfferBinding } = await import("../src/offer-binding.ts");
  const candidate = (staticCount: number) => ({
    variantId: V(9),
    sourceRuleId: "rule",
    actionType: "static_variants" as const,
    score: 1,
    customAttributes: Array.from({ length: staticCount }, (_, i) => ({
      key: `static${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}`,
      value: "on",
    })),
    attributeBinding: {
      mode: "inherit_from_cart" as const,
      requiredKeys: ["design"],
      sourceStrategy: "primary_line" as const,
      missingPolicy: "hide" as const,
    },
  });
  const cartLines = [line(1, [design])];

  const accepted = resolveOfferBinding(cartLines, candidate(63));
  expect(accepted?.customAttributes).toHaveLength(64);
  expect(accepted?.customAttributes).toContainEqual(design);

  const over = candidate(64);
  expect(resolveOfferBinding(cartLines, over)).toBeNull();
  expect(bindingDropReason(cartLines, over)).toBe("too_many_attributes");
});
