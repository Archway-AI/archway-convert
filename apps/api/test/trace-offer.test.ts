import { Secret } from "@archwayai/convert-host";
import { expect, it, vi } from "vitest";
import { traceOffer, TraceOfferBodySchema, type DebugDeps } from "../src/routes/debug.ts";

vi.mock("@archwayai/convert-db", async (original) => ({
  ...(await original<typeof import("@archwayai/convert-db")>()),
  withTenantTransaction: async (
    _pool: unknown,
    _tenant: string,
    read: (client: unknown) => Promise<unknown>,
  ) => read({ query: async () => ({ rows: [{ status: "active", config_digest: null }] }) }),
}));
vi.mock("../src/cache.ts", () => ({ activeWorkspace: async () => null }));

it.each([
  ["JPY", 125],
  ["KWD", 1255],
] as const)(
  "traces host product details without rescaling %s prices",
  async (currencyCode, priceCents) => {
    const variantId = "gid://shopify/ProductVariant/888";
    const product = {
      title: "Stoneware mug",
      variantTitle: "Clay",
      currencyCode,
      priceCents,
      imageUrl: "https://cdn.example.com/mug.png",
    };
    const deps: DebugDeps = {
      pool: {} as DebugDeps["pool"],
      subjectHashKey: new Secret("subject-key-for-local-trace-tests"),
      hostPort: {
        resolveCatalogVariants: async () => [
          {
            ...product,
            productId: "gid://shopify/Product/42",
            variantId,
            available: true,
            inventoryQuantity: 3,
          },
        ],
      } as unknown as DebugDeps["hostPort"],
    };
    const result = await traceOffer(
      deps,
      TraceOfferBodySchema.parse({
        tenantId: "10000000-0000-4000-8000-000000000001",
        context: { cart: { currencyCode, subtotalCents: 0, lines: [] }, copurchaseEdges: [] },
        ruleset: {
          id: "mugs",
          name: "Mugs",
          version: 1,
          enabled: true,
          rules: [
            {
              id: "mug",
              match: "all",
              conditions: [],
              action: { type: "static_variants", variantIds: [variantId] },
            },
          ],
        },
      }),
    );
    expect(result).toMatchObject({
      status: 200,
      body: { catalogSource: "host", wouldServe: true, offers: [{ variantId, product }] },
    });
  },
);
