import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  SHOPIFY_DEPLOYMENT,
  Secret,
  createHostKitPort,
  createShopifyFunctionAdminPort,
  createShopifyFunctionsReconciler,
  wrapHostPortWithShadowFence,
  type AdminGraphql,
  type TenantGrant,
} from "../src/index.ts";

interface RecordedSinkRequest {
  readonly method: string;
  readonly pathname: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
}

const TENANT_ID = "0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d";
const GRANT: TenantGrant = {
  host: { id: "shopify" } as TenantGrant["host"],
  shop: "shadow-shop.myshopify.com" as TenantGrant["shop"],
  grant: {
    tenant: {
      kind: "shop",
      host: "shopify",
      deployment: "shopify.com",
      shopId: "123456",
    },
    app: "convert",
  } as TenantGrant["grant"],
};

const sampleProfile = {
  blocks: [
    {
      blockType: "smart_cart_progress_bar" as const,
      key: "ship",
      surface: "cart" as const,
      slot: "cart_top",
      displayOrder: 0,
      enabled: true,
      currencyCode: "USD",
      tiers: [
        { thresholdCents: 5000, rewardType: "free_shipping" as const, label: "Free shipping" },
      ],
    },
    {
      blockType: "smart_cart_addon" as const,
      key: "addon",
      surface: "cart" as const,
      slot: "cart_items",
      displayOrder: 1,
      enabled: true,
      heading: "Add on",
      variantId: "gid://shopify/ProductVariant/9",
      defaultEnabled: false,
      customAttributes: [],
      cartTransformBundles: [
        {
          type: "lines_merge" as const,
          parentVariantId: "gid://shopify/ProductVariant/100",
          title: "Starter bundle",
          components: [
            { variantId: "gid://shopify/ProductVariant/1", quantity: 1 },
            { variantId: "gid://shopify/ProductVariant/2", quantity: 1 },
          ],
          discountPercent: 10,
        },
      ],
    },
  ],
};

describe("Convert host shadow fence", () => {
  const sinkRequests: RecordedSinkRequest[] = [];
  let sinkServer: ReturnType<typeof createServer>;
  let sinkUrl = "";

  beforeAll(async () => {
    sinkServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      sinkRequests.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        headers: { ...req.headers },
        body: raw ? JSON.parse(raw) : null,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => sinkServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = sinkServer.address() as AddressInfo;
    sinkUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => sinkServer.close(() => resolve()));
  });

  it("forces reconcileProfileFunctions into dryRun: true with 0 Shopify GraphQL mutations and forwards diff to shadow sink", async () => {
    sinkRequests.length = 0;
    const mutationCalls: string[] = [];

    const admin: AdminGraphql = vi.fn(async (_host, _shop, _token, query) => {
      if (query.includes("mutation ")) {
        mutationCalls.push(query);
        throw new Error(`live_shopify_mutation_must_not_run:${query.slice(0, 60)}`);
      }
      if (query.includes("ConvertGrantedScopes")) {
        return {
          ok: true as const,
          value: {
            data: {
              currentAppInstallation: {
                accessScopes: [{ handle: "write_discounts" }, { handle: "write_cart_transforms" }],
              },
            },
          },
        };
      }
      if (query.includes("ConvertDiscounts")) {
        return {
          ok: true as const,
          value: {
            data: {
              discountNodes: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      if (query.includes("ConvertCartTransforms")) {
        return {
          ok: true as const,
          value: {
            data: {
              cartTransforms: {
                nodes: [],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        };
      }
      throw new Error(`unexpected_query:${query}`);
    });

    const custody = {
      async get() {
        return {
          mode: "non-expiring" as const,
          shop: GRANT.shop,
          host: "shopify" as const,
          deployment: SHOPIFY_DEPLOYMENT,
          accessToken: new Secret("synthetic_shopify_token_0001"),
          scopes: ["write_discounts", "write_cart_transforms"],
          obtainedAt: new Date("2026-12-01T00:00:00.000Z"),
          grantId: "grant-shadow-1",
        };
      },
    };

    const reconcile = createShopifyFunctionsReconciler({
      resolveGrant: async () => GRANT,
      custody,
      admin,
      shadowMode: true,
      shadowSinkUrl: sinkUrl,
    });

    // Caller explicitly passes dryRun: false, yet shadowMode MUST force dryRun: true and 0 mutations!
    const result = await reconcile({
      tenantId: TENANT_ID,
      profile: sampleProfile as never,
      dryRun: false,
    });

    expect(mutationCalls).toEqual([]);
    expect("dryRun" in result && result.dryRun).toBe(true);
    if (!("skipped" in result)) {
      expect(result.discounts.created).toEqual(["ship.shipping.5000"]);
      expect(result.cartTransforms.created).toHaveLength(1);
    }

    const reconcileCalls = sinkRequests.filter(
      (r) => r.pathname === "/webhook/convert/reconcile-functions",
    );
    expect(reconcileCalls).toHaveLength(1);
    expect(reconcileCalls[0]!.headers["x-archway-shadow-sink"]).toBe("1");
    expect(reconcileCalls[0]!.body).toMatchObject({
      shadow: true,
      app: "convert",
      action: "reconcile-functions",
      tenantId: TENANT_ID,
      requestedDryRun: false,
      effectiveDryRun: true,
    });

    // Defense-in-depth: calling mutating methods directly on shadow-mode admin port makes 0 GraphQL mutations.
    const port = createShopifyFunctionAdminPort({
      tenantId: TENANT_ID,
      resolveGrant: async () => GRANT,
      custody,
      admin,
      shadowMode: true,
      shadowSinkUrl: sinkUrl,
    });
    await port.deleteCartTransform("gid://shopify/CartTransform/1");
    expect(mutationCalls).toEqual([]);
  });

  it("fences hostPort.writeOrderMetafield and wrapHostPortWithShadowFence with 0 Shopify mutations", async () => {
    sinkRequests.length = 0;
    let liveAdminCalls = 0;

    const admin: AdminGraphql = vi.fn(async () => {
      liveAdminCalls += 1;
      throw new Error("live_metafieldsSet_must_not_run");
    });

    const hostPort = createHostKitPort({
      resolveGrant: async () => GRANT,
      custody: {
        async get() {
          return {
            mode: "non-expiring" as const,
            shop: GRANT.shop,
            host: "shopify" as const,
            deployment: SHOPIFY_DEPLOYMENT,
            accessToken: new Secret("synthetic_shopify_token_0001"),
            scopes: ["write_orders"],
            obtainedAt: new Date("2026-12-01T00:00:00.000Z"),
            grantId: "grant-shadow-2",
          };
        },
      },
      analytics: async () => {},
      admin,
      shadowMode: true,
      shadowSinkUrl: sinkUrl,
    });

    const outcome = await hostPort.writeOrderMetafield({
      tenantId: TENANT_ID,
      orderId: "gid://shopify/Order/5551",
      namespace: "$app:convert",
      key: "survey_response",
      type: "json",
      value: JSON.stringify({ answer: "friend" }),
    });
    expect(outcome).toEqual({ status: "written" });

    // Invalid order ID still fails closed.
    const bad = await hostPort.writeOrderMetafield({
      tenantId: TENANT_ID,
      orderId: "not a valid order",
      namespace: "$app:convert",
      key: "survey_response",
      type: "json",
      value: "{}",
    });
    expect(bad).toEqual({ status: "failed", reason: "invalid_order_id" });

    // Wrapper also fences any custom hostPort implementation.
    const wrapped = wrapHostPortWithShadowFence(
      {
        async writeOrderMetafield() {
          liveAdminCalls += 1;
          throw new Error("underlying_writeOrderMetafield_must_not_run");
        },
        async resolveCatalogVariants() {
          return [];
        },
        async emitAnalyticsEvent() {},
        async confirmOrderOwnership() {
          return "confirmed";
        },
      },
      { sinkUrl },
    );
    const wrappedOutcome = await wrapped.writeOrderMetafield({
      tenantId: TENANT_ID,
      orderId: "5552",
      namespace: "$app:convert",
      key: "survey_response",
      type: "single_line_text_field",
      value: "instagram",
    });
    expect(wrappedOutcome).toEqual({ status: "written" });

    expect(liveAdminCalls).toBe(0);
    const metafieldCalls = sinkRequests.filter(
      (r) => r.pathname === "/webhook/convert/order-metafield",
    );
    expect(metafieldCalls).toHaveLength(2);
    expect(metafieldCalls[0]!.body).toMatchObject({
      shadow: true,
      app: "convert",
      action: "order-metafield",
      tenantId: TENANT_ID,
      orderId: "gid://shopify/Order/5551",
    });
  });
});
