import { createHmac, randomUUID } from "node:crypto";
import { DEFAULT_BRAND_KIT, type ArchwayBrandKitV1 } from "@archwayai/convert-config";
import { describe, expect, it } from "vitest";
import {
  createConvertEvent,
  createShopifyShellCatalogHostPort,
  HostPortError,
  MAX_SHOPIFY_SHELL_BRAND_KIT_RESPONSE_BYTES,
  MAX_SHOPIFY_SHELL_CATALOG_RESPONSE_BYTES,
  parseShopifyCatalogBridgeUrl,
  Secret,
  SHOPIFY_SHELL_BRAND_KIT_PATH,
  SHOPIFY_SHELL_BRAND_KIT_SIGNATURE_CONTEXT,
  SHOPIFY_SHELL_CATALOG_PATH,
  SHOPIFY_SHELL_CATALOG_SIGNATURE_CONTEXT,
  signShopifyShellBrandKitRequest,
  signShopifyShellCatalogRequest,
  syncConvertBrandKitToShopifyShell,
  type CatalogVariant,
} from "../src/index.ts";

const SECRET = new Secret("shopify-shell-catalog-bridge-secret-0123456789");
const TENANT_A = "0193f9a2-7c1e-7d4a-8b2c-1234567890ab";
const TENANT_B = "0193f9a2-7c1e-7d4a-8b2c-abcdefabcdef";
const SHOP_A = "alpha-shop.myshopify.com";
const SHOP_B = "beta-shop.myshopify.com";

const sampleVariant = (id: string, extra: Partial<CatalogVariant> = {}): CatalogVariant => ({
  variantId: id,
  productId: `gid://shopify/Product/${id}`,
  title: `Product ${id} - Blue`,
  variantTitle: "Blue",
  priceCents: 2499,
  currencyCode: "USD",
  available: true,
  imageUrl: `https://cdn.shopify.com/s/files/1/${id}.jpg`,
  inventoryQuantity: 12,
  collectionIds: ["gid://shopify/Collection/1"],
  ...extra,
});

interface RecordedFetch {
  readonly url: string;
  readonly method: string | undefined;
  readonly redirect: RequestInit["redirect"];
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly signal: AbortSignal | null | undefined;
}

function makeRecorder(responder: (req: RecordedFetch) => Promise<Response> | Response): {
  readonly calls: RecordedFetch[];
  readonly fetchImpl: typeof fetch;
} {
  const calls: RecordedFetch[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const record: RecordedFetch = {
      url,
      method: init?.method,
      redirect: init?.redirect,
      headers,
      body: typeof init?.body === "string" ? init.body : "",
      signal: init?.signal,
    };
    calls.push(record);
    return responder(record);
  };
  return { calls, fetchImpl };
}

describe("signShopifyShellCatalogRequest & parseShopifyCatalogBridgeUrl", () => {
  it("computes the locked v2 HMAC-SHA256 signature over the canonical 6-line payload", () => {
    const rawBody = JSON.stringify({
      shopDomain: SHOP_A,
      action: "resolve_variants",
      ids: ["v1"],
    });
    const timestamp = "1760000000";
    const nonce = "0123456789abcdef0123456789abcdef";
    const actual = signShopifyShellCatalogRequest({
      secret: SECRET,
      timestamp,
      nonce,
      rawBody,
    });
    const expectedHex = createHmac("sha256", SECRET.reveal())
      .update(
        [
          SHOPIFY_SHELL_CATALOG_SIGNATURE_CONTEXT,
          "POST",
          SHOPIFY_SHELL_CATALOG_PATH,
          timestamp,
          nonce,
          rawBody,
        ].join("\n"),
      )
      .digest("hex");
    expect(SHOPIFY_SHELL_CATALOG_PATH).toBe("/v1/host/convert/catalog");
    expect(SHOPIFY_SHELL_CATALOG_SIGNATURE_CONTEXT).toBe("shopify-shell-convert-catalog-v1");
    expect(actual).toBe(`v2=${expectedHex}`);
  });

  it("validates https origins and loopback http origins with explicit ports", () => {
    expect(parseShopifyCatalogBridgeUrl("https://growthkit.archwayai.com")).toBe(
      "https://growthkit.archwayai.com",
    );
    expect(parseShopifyCatalogBridgeUrl("https://growthkit.archwayai.com/")).toBe(
      "https://growthkit.archwayai.com",
    );
    expect(parseShopifyCatalogBridgeUrl("http://127.0.0.1:4320")).toBe("http://127.0.0.1:4320");
    expect(parseShopifyCatalogBridgeUrl("http://localhost:4320/")).toBe("http://localhost:4320");
    expect(parseShopifyCatalogBridgeUrl("http://[::1]:4320")).toBe("http://[::1]:4320");

    for (const invalid of [
      undefined,
      "",
      "http://growthkit.archwayai.com",
      "http://growthkit.archwayai.com:4320",
      "http://127.0.0.1",
      "http://localhost",
      "http://[::1]",
      "http://127.0.0.1:04320",
      "https://growthkit.archwayai.com/v1/host/convert/catalog",
      "https://growthkit.archwayai.com?foo=1",
      "https://growthkit.archwayai.com#frag",
      "https://user:pass@growthkit.archwayai.com",
      "https://growthkit.archwayai.com\n",
      "ftp://growthkit.archwayai.com",
    ]) {
      expect(parseShopifyCatalogBridgeUrl(invalid), String(invalid)).toBeUndefined();
    }
  });
});

describe("createShopifyShellCatalogHostPort", () => {
  it("refuses invalid bridgeOrigin or blank secret at construction time", () => {
    expect(() =>
      createShopifyShellCatalogHostPort({
        bridgeOrigin: "http://example.com:4320",
        secret: SECRET,
        resolveShopDomain: async () => SHOP_A,
      }),
    ).toThrow(RangeError);
    expect(() =>
      createShopifyShellCatalogHostPort({
        bridgeOrigin: "http://127.0.0.1:4320",
        secret: new Secret("   "),
        resolveShopDomain: async () => SHOP_A,
      }),
    ).toThrow(RangeError);
  });

  it("sends signed POST requests for variants, collections, and products and sanitizes responses", async () => {
    let tick = 1_760_000_000_000;
    let nonceCounter = 0;
    const { calls, fetchImpl } = makeRecorder((req) => {
      const body = JSON.parse(req.body) as { action: string; ids: string[] };
      if (body.action === "resolve_variants") {
        return Response.json({
          status: "ok",
          variants: [
            {
              ...sampleVariant("v1"),
              imageUrl: "https://cdn.shopify.com/s/files/1/v1.jpg",
            },
            {
              ...sampleVariant("v2"),
              variantTitle: "Default Title",
              imageUrl: "http://insecure.example/v2.jpg",
            },
          ],
        });
      }
      if (body.action === "resolve_collections") {
        return Response.json({
          status: "ok",
          variants: [sampleVariant("cv1", { collectionIds: ["col_1"] })],
        });
      }
      return Response.json({
        status: "ok",
        variants: [sampleVariant("pv1", { productId: "prod_1" })],
      });
    });

    const port = createShopifyShellCatalogHostPort({
      bridgeOrigin: "http://127.0.0.1:4320/",
      secret: SECRET,
      resolveShopDomain: async (tenantId) => (tenantId === TENANT_A ? SHOP_A : undefined),
      fetchImpl,
      now: () => tick,
      nonce: () => String(++nonceCounter).padStart(32, "0"),
      catalogCacheTtlMs: 0,
    });

    const variants = await port.resolveCatalogVariants({
      tenantId: TENANT_A,
      variantIds: ["v1", "v2"],
    });
    expect(variants).toEqual([
      sampleVariant("v1"),
      {
        variantId: "v2",
        productId: "gid://shopify/Product/v2",
        title: "Product v2 - Blue",
        priceCents: 2499,
        currencyCode: "USD",
        available: true,
        inventoryQuantity: 12,
        collectionIds: ["gid://shopify/Collection/1"],
      },
    ]);

    expect(calls[0]!.url).toBe("http://127.0.0.1:4320/v1/host/convert/catalog");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.redirect).toBe("error");
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
    expect(calls[0]!.headers["accept"]).toBe("application/json");
    expect(calls[0]!.headers["x-archway-timestamp"]).toBe("1760000000");
    expect(calls[0]!.headers["x-archway-nonce"]).toBe("00000000000000000000000000000001");
    expect(calls[0]!.headers["x-archway-signature"]).toBe(
      signShopifyShellCatalogRequest({
        secret: SECRET,
        timestamp: "1760000000",
        nonce: "00000000000000000000000000000001",
        rawBody: calls[0]!.body,
      }),
    );
    expect(JSON.parse(calls[0]!.body)).toEqual({
      shopDomain: SHOP_A,
      action: "resolve_variants",
      ids: ["v1", "v2"],
    });

    const fromCol = await port.resolveCollectionVariants!({
      tenantId: TENANT_A,
      collectionIds: ["col_1"],
      limitPerCollection: 12,
    });
    expect(JSON.parse(calls[1]!.body)).toEqual({
      shopDomain: SHOP_A,
      action: "resolve_collections",
      ids: ["col_1"],
      limitPerCollection: 12,
    });
    expect(fromCol).toEqual([expect.objectContaining({ variantId: "cv1", manualOrder: 0 })]);

    const fromProd = await port.resolveProductVariants!({
      tenantId: TENANT_A,
      productIds: ["prod_1"],
    });
    expect(JSON.parse(calls[2]!.body)).toEqual({
      shopDomain: SHOP_A,
      action: "resolve_products",
      ids: ["prod_1"],
    });
    expect(fromProd).toEqual([expect.objectContaining({ variantId: "pv1", productId: "prod_1" })]);
    tick += 1000;
  });

  it("maps refused, HTTP, malformed, oversized, unknown-tenant, timeout, and abort errors strictly", async () => {
    const scenarios: Array<{
      name: string;
      respond: (req: RecordedFetch) => Promise<Response> | Response;
      expected: string;
    }> = [
      {
        name: "refused not_installed",
        respond: () => Response.json({ status: "refused", reason: "not_installed" }),
        expected: "no_token",
      },
      {
        name: "refused missing_scope",
        respond: () => Response.json({ status: "refused", reason: "missing_scope" }),
        expected: "refused",
      },
      {
        name: "refused unknown reason",
        respond: () => Response.json({ status: "refused", reason: "other" }),
        expected: "graphql_error",
      },
      {
        name: "HTTP 503",
        respond: () => new Response("unavailable", { status: 503 }),
        expected: "http_error",
      },
      {
        name: "HTTP 401",
        respond: () => new Response("unauthorized", { status: 401 }),
        expected: "http_error",
      },
      {
        name: "invalid JSON",
        respond: () => new Response("{not-json", { status: 200 }),
        expected: "graphql_error",
      },
      {
        name: "invalid schema (negative priceCents)",
        respond: () =>
          Response.json({
            status: "ok",
            variants: [{ ...sampleVariant("v1"), priceCents: -1 }],
          }),
        expected: "graphql_error",
      },
      {
        name: "invalid schema (missing variants array)",
        respond: () => Response.json({ status: "ok", variants: "nope" }),
        expected: "graphql_error",
      },
      {
        name: "oversized content-length header",
        respond: () =>
          new Response("{}", {
            status: 200,
            headers: {
              "content-length": String(MAX_SHOPIFY_SHELL_CATALOG_RESPONSE_BYTES + 1),
            },
          }),
        expected: "graphql_error",
      },
      {
        name: "oversized streamed body without content-length",
        respond: () => {
          const big = new Uint8Array(MAX_SHOPIFY_SHELL_CATALOG_RESPONSE_BYTES + 64).fill(0x20);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(big);
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        },
        expected: "graphql_error",
      },
      {
        name: "network failure",
        respond: () => {
          throw new TypeError("fetch failed");
        },
        expected: "network_error",
      },
    ];

    for (const scenario of scenarios) {
      const { fetchImpl } = makeRecorder(scenario.respond);
      const port = createShopifyShellCatalogHostPort({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        resolveShopDomain: async () => SHOP_A,
        fetchImpl,
        catalogCacheTtlMs: 0,
      });
      await expect(
        port.resolveCatalogVariants({ tenantId: TENANT_A, variantIds: ["v1"] }),
        scenario.name,
      ).rejects.toEqual(new HostPortError(scenario.expected as never));
    }

    // Unknown tenant and invalid shop domain
    const port = createShopifyShellCatalogHostPort({
      bridgeOrigin: "https://growthkit.archwayai.com",
      secret: SECRET,
      resolveShopDomain: async (tenantId) =>
        tenantId === TENANT_A ? "not-a-shopify-host.example" : undefined,
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    await expect(
      port.resolveCatalogVariants({ tenantId: TENANT_B, variantIds: ["v1"] }),
    ).rejects.toEqual(new HostPortError("unknown_tenant"));
    await expect(
      port.resolveCatalogVariants({ tenantId: TENANT_A, variantIds: ["v1"] }),
    ).rejects.toEqual(new HostPortError("unknown_shop"));
  });

  it("maps caller abort to aborted and internal timeout to network_error", async () => {
    let capturedSignal: AbortSignal | null | undefined;
    let notifyFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      notifyFetchStarted = resolve;
    });
    const { fetchImpl } = makeRecorder(
      (req) =>
        new Promise((_resolve, reject) => {
          capturedSignal = req.signal;
          notifyFetchStarted?.();
          if (req.signal?.aborted) {
            reject(req.signal.reason ?? new Error("aborted"));
            return;
          }
          req.signal?.addEventListener(
            "abort",
            () => reject(req.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        }),
    );

    const port = createShopifyShellCatalogHostPort({
      bridgeOrigin: "http://127.0.0.1:4320",
      secret: SECRET,
      resolveShopDomain: async () => SHOP_A,
      fetchImpl,
      timeoutMs: 120,
      catalogCacheTtlMs: 0,
    });

    const controller = new AbortController();
    const pendingAbort = port.resolveCatalogVariants({
      tenantId: TENANT_A,
      variantIds: ["v1"],
      signal: controller.signal,
    });
    await fetchStarted;
    controller.abort();
    await expect(pendingAbort).rejects.toEqual(new HostPortError("aborted"));
    expect(capturedSignal?.aborted).toBe(true);

    // Timeout (no caller abort) -> network_error
    await expect(
      port.resolveCatalogVariants({ tenantId: TENANT_A, variantIds: ["v1"] }),
    ).rejects.toEqual(new HostPortError("network_error"));
  });

  it("caches variants, collections and products per tenant with single-flight coalescing, TTL, and no error caching", async () => {
    let clock = 10_000;
    let shouldFail = false;
    const { calls, fetchImpl } = makeRecorder((req) => {
      if (shouldFail) return new Response("boom", { status: 502 });
      const body = JSON.parse(req.body) as { shopDomain: string; action: string; ids: string[] };
      const label = body.shopDomain === SHOP_A ? "Alpha" : "Beta";
      if (body.action === "resolve_collections") {
        return Response.json({
          status: "ok",
          variants: body.ids.map((col) =>
            sampleVariant(`${label}-${col}`, { title: label, collectionIds: [col] }),
          ),
        });
      }
      if (body.action === "resolve_products") {
        return Response.json({
          status: "ok",
          variants: body.ids.map((prod) =>
            sampleVariant(`${label}-${prod}`, { productId: prod, title: label }),
          ),
        });
      }
      return Response.json({
        status: "ok",
        variants: body.ids.map((id) => sampleVariant(id, { title: label })),
      });
    });

    const port = createShopifyShellCatalogHostPort({
      bridgeOrigin: "http://127.0.0.1:4320",
      secret: SECRET,
      resolveShopDomain: async (tenantId) => (tenantId === TENANT_A ? SHOP_A : SHOP_B),
      fetchImpl,
      now: () => clock,
      catalogCacheTtlMs: 5_000,
    });

    // Concurrent calls for the same tenant coalesce into a single HTTP request.
    const [a1, a2] = await Promise.all([
      port.resolveCatalogVariants({ tenantId: TENANT_A, variantIds: ["v1"] }),
      port.resolveCatalogVariants({ tenantId: TENANT_A, variantIds: ["v1"] }),
    ]);
    expect(calls).toHaveLength(1);
    expect(a1[0]!.title).toBe("Alpha");
    expect(a2).toEqual(a1);

    // Tenant B is isolated and NEVER receives Tenant A's cached variant.
    const b1 = await port.resolveCatalogVariants({ tenantId: TENANT_B, variantIds: ["v1"] });
    expect(calls).toHaveLength(2);
    expect(b1[0]!.title).toBe("Beta");

    // Collection and product caches are tenant-isolated too.
    expect(
      (await port.resolveCollectionVariants!({ tenantId: TENANT_A, collectionIds: ["c1"] }))[0]!
        .title,
    ).toBe("Alpha");
    expect(
      (await port.resolveCollectionVariants!({ tenantId: TENANT_A, collectionIds: ["c1"] }))[0]!
        .title,
    ).toBe("Alpha");
    expect(
      (await port.resolveCollectionVariants!({ tenantId: TENANT_B, collectionIds: ["c1"] }))[0]!
        .title,
    ).toBe("Beta");
    expect(calls).toHaveLength(4);

    expect(
      (await port.resolveProductVariants!({ tenantId: TENANT_A, productIds: ["p1"] }))[0]!.title,
    ).toBe("Alpha");
    expect(
      (await port.resolveProductVariants!({ tenantId: TENANT_A, productIds: ["p1"] }))[0]!.title,
    ).toBe("Alpha");
    expect(
      (await port.resolveProductVariants!({ tenantId: TENANT_B, productIds: ["p1"] }))[0]!.title,
    ).toBe("Beta");
    expect(calls).toHaveLength(6);

    // After TTL expiry, errors are NOT cached so subsequent recovery succeeds.
    clock += 6_000;
    shouldFail = true;
    await expect(
      port.resolveCatalogVariants({ tenantId: TENANT_A, variantIds: ["v1"] }),
    ).rejects.toEqual(new HostPortError("http_error"));
    expect(calls).toHaveLength(7);

    shouldFail = false;
    const recovered = await port.resolveCatalogVariants({ tenantId: TENANT_A, variantIds: ["v1"] });
    expect(calls).toHaveLength(8);
    expect(recovered[0]!.title).toBe("Alpha");
  });

  it("delegates non-catalog operations to fallback and fails closed without one", async () => {
    const events: unknown[] = [];
    const withFallback = createShopifyShellCatalogHostPort({
      bridgeOrigin: "http://127.0.0.1:4320",
      secret: SECRET,
      resolveShopDomain: async () => SHOP_A,
      fallback: {
        writeOrderMetafield: async () => ({ status: "written" }),
        confirmOrderOwnership: async () => "confirmed",
        getOrderSummary: async () => ({
          status: "found",
          order: { orderId: "gid://shopify/Order/1", createdAtMs: 1_000 },
        }),
        emitAnalyticsEvent: async (e) => void events.push(e),
      },
    });
    expect(
      await withFallback.writeOrderMetafield({
        tenantId: TENANT_A,
        orderId: "1",
        namespace: "archway_convert",
        key: "src",
        value: "ig",
        type: "single_line_text_field",
      }),
    ).toEqual({ status: "written" });
    expect(await withFallback.confirmOrderOwnership({ tenantId: TENANT_A, orderId: "1" })).toBe(
      "confirmed",
    );
    expect(await withFallback.getOrderSummary!({ tenantId: TENANT_A, orderId: "1" })).toMatchObject(
      { status: "found" },
    );
    const ev = createConvertEvent({
      eventName: "survey_submitted",
      tenantId: randomUUID(),
      properties: {},
    });
    await withFallback.emitAnalyticsEvent(ev);
    expect(events).toEqual([ev]);

    const bare = createShopifyShellCatalogHostPort({
      bridgeOrigin: "http://127.0.0.1:4320",
      secret: SECRET,
      resolveShopDomain: async () => SHOP_A,
    });
    expect(
      await bare.writeOrderMetafield({
        tenantId: TENANT_A,
        orderId: "1",
        namespace: "archway_convert",
        key: "src",
        value: "ig",
        type: "single_line_text_field",
      }),
    ).toEqual({ status: "failed", reason: "no_token" });
    expect(await bare.confirmOrderOwnership({ tenantId: TENANT_A, orderId: "1" })).toBe(
      "unavailable",
    );
    expect(bare.getOrderSummary).toBeUndefined();
    await expect(bare.emitAnalyticsEvent(ev)).rejects.toEqual(new HostPortError("refused"));
  });

  it("canonicalizes numeric Shopify IDs so numeric callers match GID bridge responses and share cache entries", async () => {
    const { calls, fetchImpl } = makeRecorder((req) => {
      const body = JSON.parse(req.body) as { action: string; ids: string[] };
      if (body.action === "resolve_variants") {
        return Response.json({
          status: "ok",
          variants: [sampleVariant("gid://shopify/ProductVariant/777", { title: "Gift Wrap" })],
        });
      }
      if (body.action === "resolve_collections") {
        return Response.json({
          status: "ok",
          variants: [
            sampleVariant("gid://shopify/ProductVariant/888", {
              collectionIds: ["gid://shopify/Collection/55"],
            }),
          ],
        });
      }
      return Response.json({
        status: "ok",
        variants: [
          sampleVariant("gid://shopify/ProductVariant/999", {
            productId: "gid://shopify/Product/42",
          }),
        ],
      });
    });

    const port = createShopifyShellCatalogHostPort({
      bridgeOrigin: "http://127.0.0.1:4320",
      secret: SECRET,
      resolveShopDomain: async () => SHOP_A,
      fetchImpl,
    });

    const fromNumeric = await port.resolveCatalogVariants({
      tenantId: TENANT_A,
      variantIds: ["777"],
    });
    expect(fromNumeric.map((v) => v.variantId)).toEqual(["gid://shopify/ProductVariant/777"]);

    // Subsequent lookup by full GID hits the same cache entry without an extra bridge call.
    const fromGid = await port.resolveCatalogVariants({
      tenantId: TENANT_A,
      variantIds: ["gid://shopify/ProductVariant/777"],
    });
    expect(fromGid).toEqual(fromNumeric);
    expect(calls).toHaveLength(1);

    const col = await port.resolveCollectionVariants!({
      tenantId: TENANT_A,
      collectionIds: ["55"],
    });
    expect(col.map((v) => v.variantId)).toEqual(["gid://shopify/ProductVariant/888"]);

    const prod = await port.resolveProductVariants!({
      tenantId: TENANT_A,
      productIds: ["42"],
    });
    expect(prod.map((v) => v.variantId)).toEqual(["gid://shopify/ProductVariant/999"]);
  });
});

describe("syncConvertBrandKitToShopifyShell", () => {
  const customBrandKit: ArchwayBrandKitV1 = {
    ...DEFAULT_BRAND_KIT,
    mode: "custom",
    colors: { ...DEFAULT_BRAND_KIT.colors, accent: "#0f766e" },
  };

  it("signs brand-kit sync requests with canonical v2 HMAC-SHA256 and posts custom or null brandKit", async () => {
    let nonceCounter = 0;
    const { calls, fetchImpl } = makeRecorder(() => Response.json({ status: "ok" }));

    const res = await syncConvertBrandKitToShopifyShell({
      bridgeOrigin: "https://growthkit.archwayai.com/",
      secret: SECRET,
      shopDomain: "Alpha-Shop.myshopify.com",
      brandKit: customBrandKit,
      pageKey: "lp_holiday_gift",
      revision: "cfg_0123456789abcdef",
      fetchImpl,
      now: () => 1_760_000_000_000,
      nonce: () => String(++nonceCounter).padStart(32, "0"),
    });
    expect(res).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.url).toBe(`https://growthkit.archwayai.com${SHOPIFY_SHELL_BRAND_KIT_PATH}`);
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("error");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["accept"]).toBe("application/json");
    expect(req.headers["x-archway-timestamp"]).toBe("1760000000");
    expect(req.headers["x-archway-nonce"]).toBe("00000000000000000000000000000001");

    const expectedHex = createHmac("sha256", SECRET.reveal())
      .update(
        [
          SHOPIFY_SHELL_BRAND_KIT_SIGNATURE_CONTEXT,
          "POST",
          SHOPIFY_SHELL_BRAND_KIT_PATH,
          "1760000000",
          "00000000000000000000000000000001",
          req.body,
        ].join("\n"),
      )
      .digest("hex");
    expect(req.headers["x-archway-signature"]).toBe(`v2=${expectedHex}`);
    expect(
      signShopifyShellBrandKitRequest({
        secret: SECRET,
        timestamp: "1760000000",
        nonce: "00000000000000000000000000000001",
        rawBody: req.body,
      }),
    ).toBe(`v2=${expectedHex}`);
    expect(JSON.parse(req.body)).toEqual({
      shopDomain: SHOP_A,
      brandKit: customBrandKit,
      pageKey: "lp_holiday_gift",
      revision: "cfg_0123456789abcdef",
    });

    // Supports brandKit: null (reset to auto-match store theme CSS) and 204 No Content
    const { calls: resetCalls, fetchImpl: resetFetch } = makeRecorder(
      () => new Response(null, { status: 204 }),
    );
    const resetRes = await syncConvertBrandKitToShopifyShell({
      bridgeOrigin: "http://127.0.0.1:4320",
      secret: SECRET,
      shopDomain: SHOP_A,
      brandKit: null,
      fetchImpl: resetFetch,
    });
    expect(resetRes).toEqual({ ok: true, status: 204 });
    expect(JSON.parse(resetCalls[0]!.body)).toEqual({
      shopDomain: SHOP_A,
      brandKit: null,
    });
  });

  it("validates bridgeOrigin, secret, shopDomain, brandKit, pageKey, and revision before calling fetch", async () => {
    let fetchCalled = false;
    const neverFetch: typeof fetch = async () => {
      fetchCalled = true;
      return Response.json({ status: "ok" });
    };

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "http://example.com:4320",
        secret: SECRET,
        shopDomain: SHOP_A,
        brandKit: customBrandKit,
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_bridge_origin" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: new Secret("   "),
        shopDomain: SHOP_A,
        brandKit: customBrandKit,
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_secret" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: "not-a-shopify-domain.example",
        brandKit: customBrandKit,
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_shop_domain" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: null as unknown as string,
        brandKit: customBrandKit,
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_shop_domain" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: 12345 as unknown as string,
        brandKit: customBrandKit,
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_shop_domain" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: SHOP_A,
        brandKit: { ...customBrandKit, colors: { ...customBrandKit.colors, bg: "red" } },
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_brand_kit" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: SHOP_A,
        brandKit: { ...customBrandKit, mode: "auto_theme" },
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_brand_kit" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: SHOP_A,
        brandKit: {
          ...customBrandKit,
          colors: { ...customBrandKit.colors, accent: "#fde68a", accentFg: "#ffffff" },
        },
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_brand_kit" });

    expect(
      await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: SHOP_A,
        brandKit: customBrandKit,
        revision: "bad-revision",
        fetchImpl: neverFetch,
      }),
    ).toEqual({ ok: false, code: "invalid_brand_kit" });

    expect(fetchCalled).toBe(false);
  });

  it("maps refused, HTTP, malformed, oversized, network, timeout, and abort outcomes without throwing or leaking secrets", async () => {
    const scenarios: Array<{
      name: string;
      respond: (req: RecordedFetch) => Promise<Response> | Response;
      expected: string;
    }> = [
      {
        name: "refused not_installed",
        respond: () => Response.json({ status: "refused", reason: "not_installed" }),
        expected: "not_installed",
      },
      {
        name: "refused missing_scope",
        respond: () => Response.json({ status: "refused", reason: "missing_scope" }),
        expected: "missing_scope",
      },
      {
        name: "refused generic",
        respond: () => Response.json({ status: "refused", reason: "rate_limited" }),
        expected: "refused",
      },
      {
        name: "refused not_installed (404)",
        respond: () =>
          Response.json({ status: "refused", reason: "not_installed" }, { status: 404 }),
        expected: "not_installed",
      },
      {
        name: "refused missing_scope (403)",
        respond: () =>
          Response.json({ status: "refused", reason: "missing_scope" }, { status: 403 }),
        expected: "missing_scope",
      },
      {
        name: "refused generic (429)",
        respond: () =>
          Response.json({ status: "refused", reason: "rate_limited" }, { status: 429 }),
        expected: "refused",
      },
      {
        name: "HTTP 502",
        respond: () => new Response("bad gateway", { status: 502 }),
        expected: "http_error",
      },
      {
        name: "HTTP 401",
        respond: () => new Response("unauthorized", { status: 401 }),
        expected: "http_error",
      },
      {
        name: "invalid JSON",
        respond: () => new Response("{bad-json", { status: 200 }),
        expected: "invalid_response",
      },
      {
        name: "unknown status payload",
        respond: () => Response.json({ status: "pending" }),
        expected: "invalid_response",
      },
      {
        name: "oversized response",
        respond: () =>
          new Response("{}", {
            status: 200,
            headers: {
              "content-length": String(MAX_SHOPIFY_SHELL_BRAND_KIT_RESPONSE_BYTES + 1),
            },
          }),
        expected: "invalid_response",
      },
      {
        name: "network error",
        respond: () => {
          throw new TypeError(`fetch failed using ${SECRET.reveal()}`);
        },
        expected: "network_error",
      },
    ];

    for (const scenario of scenarios) {
      const { fetchImpl } = makeRecorder(scenario.respond);
      const outcome = await syncConvertBrandKitToShopifyShell({
        bridgeOrigin: "https://growthkit.archwayai.com",
        secret: SECRET,
        shopDomain: SHOP_A,
        brandKit: customBrandKit,
        fetchImpl,
      });
      expect(outcome, scenario.name).toEqual({ ok: false, code: scenario.expected });
      expect(JSON.stringify(outcome)).not.toContain(SECRET.reveal());
    }

    // Pre-aborted signal returns aborted cleanly without fetching
    const controller = new AbortController();
    controller.abort();
    const aborted = await syncConvertBrandKitToShopifyShell({
      bridgeOrigin: "https://growthkit.archwayai.com",
      secret: SECRET,
      shopDomain: SHOP_A,
      brandKit: customBrandKit,
      signal: controller.signal,
      fetchImpl: async () => {
        throw new Error("should not run");
      },
    });
    expect(aborted).toEqual({ ok: false, code: "aborted" });

    // Real request timeout via AbortSignal.timeout returns timeout (not network_error)
    const timedOut = await syncConvertBrandKitToShopifyShell({
      bridgeOrigin: "https://growthkit.archwayai.com",
      secret: SECRET,
      shopDomain: SHOP_A,
      brandKit: customBrandKit,
      timeoutMs: 100,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    expect(timedOut).toEqual({ ok: false, code: "timeout" });
  });
});
