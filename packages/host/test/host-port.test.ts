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
        priceCents: 3450,
        currencyCode: "USD",
        available: true,
      },
      {
        variantId: "gid://shopify/ProductVariant/2",
        productId: "gid://shopify/Product/11",
        title: "Story - Softcover",
        priceCents: 1999,
        currencyCode: "USD",
        available: false,
      },
    ]);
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
      ["gid://shopify/ProductVariant/7", "Story", 10],
      ["gid://shopify/ProductVariant/8", "Story - Hardcover", 100000],
    ]);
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
});
