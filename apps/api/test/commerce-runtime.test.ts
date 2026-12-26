import { randomUUID } from "node:crypto";
import { provisionTenant } from "@archwayai/convert-db";
import {
  Secret,
  tenantKeyToString,
  parseTenantKey,
  startExportSurveyResponses,
} from "@archwayai/convert-host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "../../../packages/db/test/support/db.ts";
import { signShopifyWebhook, signStorefrontSessionToken } from "../src/index.ts";
import { createHostClaims } from "../src/runtime/host-claims.ts";
import { bootConvertApiServer, bootConvertWorker, parseRuntimeEnv } from "../src/runtime/index.ts";

const deliver = vi.hoisted(() => vi.fn(async (_url: string, _body: unknown) => ({ ok: true })));
vi.mock("@archwayai/convert-host/sinks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archwayai/convert-host/sinks")>()),
  createPinnedSinkClient: ({ url }: { url: string }) => ({
    postJson: (body: unknown) => deliver(url, body),
  }),
}));

describe("installed Commerce host in the production entry points", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });
  const domain = "fieldwork-goods.myshopify.com";
  const deployment = "commerce.example.test";
  const clientId = "fieldwork-client";
  const env = {
    NODE_ENV: "production",
    PORT: "0",
    CONVERT_SUBJECT_HASH_KEY: randomUUID(),
    CONVERT_PROVIDER_SECRET: randomUUID(),
    CONVERT_STOREFRONT_SESSION_SECRET: randomUUID(),
    CONVERT_ADMIN_TOKEN: randomUUID(),
    CONVERT_ADMIN_TENANT_IDS: "all",
    COMMERCE_ORG_ID: randomUUID(),
    COMMERCE_CLIENT_SECRET: randomUUID(),
    COMMERCE_CLIENT_ID: clientId,
    COMMERCE_SHOP_DOMAIN: domain,
    COMMERCE_HOST_ORIGIN: "https://" + deployment,
    CONVERT_APP_ORIGIN: "https://convert.example.test",
    CONVERT_CUSTODY_ORIGIN: "https://custody.example.test",
    CONVERT_CUSTODY_TOKEN: randomUUID(),
    CONVERT_DISPATCH_ORIGIN: "https://dispatcher.example.test",
    CONVERT_DISPATCH_SECRET: randomUUID(),
  };

  it("refuses incomplete, ambiguous or insecure live bindings", () => {
    for (const bad of [
      { CONVERT_CUSTODY_TOKEN: undefined },
      { CONVERT_CUSTODY_ORIGIN: "http://custody.example.test" },
      { COMMERCE_HOST_ORIGIN: "https://bad.example.test/path" },
      { COMMERCE_SHOP_DOMAIN: "example.test" },
      { CONVERT_SHADOW_MODE: "true" },
      { CONVERT_DISPATCH_SECRET: "short" },
      {
        SHOPIFY_SHELL_PROVISIONING_SECRET: randomUUID(),
        CONVERT_SHOPIFY_CATALOG_BRIDGE_URL: "https://shell.example.test",
      },
    ]) {
      expect(() =>
        parseRuntimeEnv({ ...env, DATABASE_URL: db.connectionString, ...bad }),
      ).toThrow();
    }
  });

  it("fences a stale delivery attempt after another worker reclaims the lease", async () => {
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:789",
      host: "shopify",
      deployment: "shopify",
      shopId: "789",
    });
    const stale = createHostClaims(db.pool, tenantId).deliveries;
    const active = createHostClaims(db.pool, tenantId).deliveries;
    expect(await stale.claim("delivery-1")).toBe("claimed");
    expect(await active.claim("delivery-1")).toBe("in_flight");
    await db.pool.query(
      "update convert.host_delivery_claims set claimed_at=now()-interval '6 minutes' where tenant_id=$1",
      [tenantId],
    );
    expect(await active.claim("delivery-1")).toBe("claimed");
    await stale.release("delivery-1");
    await stale.complete("delivery-1");
    expect(await stale.claim("delivery-1")).toBe("in_flight");
    await active.complete("delivery-1");
    expect(await stale.claim("delivery-1")).toBe("processed");
  });

  it("checks grant, deduplicates across restart, handles erasure and refuses an unapproved shop purge", async () => {
    const key = parseTenantKey({ kind: "stopgap", host: "commerce", clientId, deployment });
    if (!key.ok) throw new Error("invalid fixture");
    const { tenantId } = await provisionTenant(db.pool, {
      tenantId: env.COMMERCE_ORG_ID,
      tenantKey: tenantKeyToString(key.value),
      host: "commerce",
      deployment,
      clientId,
    });
    await db.pool.query(
      `insert into convert.host_connections
      (tenant_id, host, deployment, shop_domain, api_version, status)
      values ($1, 'commerce', $2, $3, '2026-10', 'active')`,
      [tenantId, deployment, domain],
    );
    const variantId = "gid://shopify/ProductVariant/123";
    await db.pool.query(
      `insert into convert.rulesets (tenant_id,key,name,definition_json,enabled)
      values ($1,'cart_upsell','Cart Upsell',$2,true)`,
      [
        tenantId,
        {
          id: "cart_upsell",
          name: "Cart Upsell",
          version: 1,
          enabled: true,
          rules: [
            {
              id: "static_r",
              match: "all",
              conditions: [],
              action: { type: "static_variants", variantIds: [variantId] },
            },
          ],
        },
      ],
    );
    await db.pool.query(
      `insert into convert.blocks (tenant_id,key,surface,slot,block_type,ruleset_key,display_order,enabled,config_json)
      values ($1,'sc_cross','cart','drawer','smart_cart_cross_sell','cart_upsell',0,true,$2)`,
      [
        tenantId,
        {
          key: "sc_cross",
          surface: "cart",
          slot: "drawer",
          blockType: "smart_cart_cross_sell",
          rulesetKey: "cart_upsell",
          displayOrder: 0,
          enabled: true,
          heading: "Pairs well",
          maxItems: 3,
          ctaLabel: "Add",
        },
      ],
    );
    await db.pool.query(
      `insert into convert.survey_responses (tenant_id,survey_key,order_id,selected_option_key)
      values ($1,'runtime_srv','gid://shopify/Order/123','discovery')`,
      [tenantId],
    );
    const grantId = randomUUID();
    const token = {
      accessToken: randomUUID(),
      mode: "non-expiring",
      host: "commerce",
      shop: domain,
      deployment,
      grantId,
      scopes: ["read_orders", "read_products"],
      obtainedAt: new Date().toISOString(),
    };
    let tokenShop = "other.myshopify.com";
    let approved = false;
    let live = true;
    const localFetch = globalThis.fetch;
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.origin === env.CONVERT_CUSTODY_ORIGIN) {
        const approval = decodeURIComponent(url.pathname).includes("redaction-approval");
        if (approval && !approved) return new Response(null, { status: 404 });
        const payload = approval ? { tenantId, grantId } : { ...token, shop: tokenShop };
        return Response.json({ etag: "version", payload: JSON.stringify(payload) });
      }
      if (url.origin === env.COMMERCE_HOST_ORIGIN) {
        if (!live) return new Response(null, { status: 401 });
        return Response.json({
          data: {
            shop: { id: "gid://shopify/Shop/1", myshopifyDomain: domain, currencyCode: "USD" },
            nodes: [
              {
                id: variantId,
                product: { id: "gid://shopify/Product/1", title: "Travel Mug" },
                price: "28.00",
                availableForSale: true,
              },
            ],
          },
        });
      }
      throw new Error("Unexpected network request");
    });
    const settings = { ...env, DATABASE_URL: db.connectionString };
    let runtime: Awaited<ReturnType<typeof bootConvertApiServer>> | undefined;
    const send = async (topic: string, fields: unknown, id: string = randomUUID()) => {
      const body = typeof fields === "string" ? fields : JSON.stringify(fields);
      const response = await localFetch(
        `http://127.0.0.1:${runtime!.server.port}/v1/webhooks/commerce`,
        {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            "x-shopify-webhook-id": id,
            "x-shopify-shop-domain": domain,
            "x-shopify-topic": topic,
            "x-shopify-api-version": "2026-10",
            "x-shopify-hmac-sha256": signShopifyWebhook(
              new Secret(env.COMMERCE_CLIENT_SECRET),
              body,
            ),
          },
        },
      );
      return { status: response.status, ...((await response.json()) as { outcome: string }) };
    };
    const row = async () =>
      (
        await db.pool.query(
          `select status,
      (select count(*)::integer from convert.order_receipts where tenant_id=$1) as receipts,
      (select count(*)::integer from convert.host_connections where tenant_id=$1) as connections
      from convert.tenants where tenant_id=$1`,
          [tenantId],
        )
      ).rows[0];
    try {
      await expect(bootConvertApiServer(settings)).rejects.toThrow("Runtime startup failed");
      tokenShop = domain;
      const worker = await bootConvertWorker({ ...settings, CONVERT_WORKER_POLL_MS: "100" });
      try {
        const exportId = randomUUID();
        const { runId } = await startExportSurveyResponses(worker.worker.runner, {
          tenantId,
          surveyKey: "runtime_srv",
          exportId,
        });
        await vi.waitFor(
          async () => {
            expect(await worker.worker.runner.getRun(runId)).toMatchObject({
              status: "completed",
              output: { exported: 1, exportRef: exportId },
            });
          },
          { timeout: 5000 },
        );
        expect(deliver).toHaveBeenCalledWith(
          env.CONVERT_DISPATCH_ORIGIN + "/v1/convert/survey-pages",
          expect.objectContaining({
            tenantId,
            exportId,
            pageIndex: 0,
            rows: [expect.objectContaining({ selectedOptionKey: "discovery" })],
          }),
        );
      } finally {
        await worker.close();
      }
      runtime = await bootConvertApiServer(settings);
      const session = signStorefrontSessionToken(
        new Secret(env.CONVERT_STOREFRONT_SESSION_SECRET),
        { tenantId },
      );
      const offer = await localFetch(`http://127.0.0.1:${runtime.server.port}/v1/offers`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + session },
        body: JSON.stringify({
          rulesetId: "cart_upsell",
          context: {
            cart: {
              currencyCode: "USD",
              subtotalCents: 3000,
              lines: [
                {
                  lineId: "l1",
                  productId: "p1",
                  variantId: "v1",
                  quantity: 1,
                  unitPriceCents: 3000,
                },
              ],
            },
          },
        }),
      });
      expect(await offer.json()).toMatchObject({
        candidates: [expect.objectContaining({ variantId, priceCents: 2800, title: "Travel Mug" })],
      });
      const order = {
        id: 123,
        created_at: new Date().toISOString(),
        currency: "USD",
        subtotal_price: "79.50",
        line_items: [{ product_id: 12, variant_id: 33, quantity: 1 }],
      };
      const webhookId = randomUUID();
      expect(await send("orders/create", order, webhookId)).toEqual({
        status: 200,
        outcome: "processed",
      });
      expect(await row()).toEqual({ status: "active", receipts: 1, connections: 1 });
      await runtime.close();
      runtime = await bootConvertApiServer(settings);
      expect(await send("orders/create", order, webhookId)).toEqual({
        status: 200,
        outcome: "duplicate",
      });
      const request = `{"shop_domain":"${domain}","customer":{"id":9007199254740993},"orders_requested":[9007199254740995],"data_request":{"id":9007199254740997}}`;
      const requestId = randomUUID();
      deliver.mockResolvedValueOnce({ ok: false });
      expect((await send("customers/data_request", request, requestId)).status).toBe(500);
      expect(await send("customers/data_request", request, requestId)).toEqual({
        status: 200,
        outcome: "processed",
      });
      expect(deliver).toHaveBeenCalledWith(
        env.CONVERT_DISPATCH_ORIGIN + "/v1/convert/privacy",
        expect.objectContaining({
          tenantId,
          customerId: "9007199254740993",
          ordersRequested: ["9007199254740995"],
          dataRequestId: "9007199254740997",
        }),
      );
      const erase = { shop_domain: domain, customer: { id: 234 }, orders_to_redact: [123] };
      expect(await send("customers/redact", erase)).toEqual({ status: 200, outcome: "processed" });
      expect(await send("customers/redact", erase)).toEqual({ status: 200, outcome: "stale" });
      await send("orders/create", order);
      expect((await row()).receipts).toBe(0);
      const uninstall = { id: 1, domain, myshopify_domain: domain };
      expect(await send("app/uninstalled", uninstall)).toEqual({
        status: 200,
        outcome: "processed",
      });
      expect((await row()).status).toBe("active");
      live = false;
      expect(await send("app/uninstalled", uninstall)).toEqual({
        status: 200,
        outcome: "processed",
      });
      expect((await row()).status).toBe("uninstalled");
      const purgeId = randomUUID();
      expect((await send("shop/redact", { shop_domain: domain }, purgeId)).status).toBe(500);
      expect((await row()).connections).toBe(1);
      approved = true;
      expect(await send("shop/redact", { shop_domain: domain }, purgeId)).toEqual({
        status: 200,
        outcome: "processed",
      });
      expect((await row()).connections).toBe(0);
    } finally {
      await runtime?.close();
      transport.mockRestore();
    }
  });
});
