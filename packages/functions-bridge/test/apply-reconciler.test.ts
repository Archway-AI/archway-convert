import type { ConvertProfile } from "@archwayai/convert-config";
import { describe, expect, it } from "vitest";
import {
  FunctionConfigurationTooLargeError,
  functionMetafieldJson,
  MAX_FUNCTION_METAFIELD_BYTES,
  MissingHostScopesError,
  reconcileProfileFunctions,
  type HostCartTransformNode,
  type HostFunctionAdminPort,
} from "../src/apply-reconciler.ts";
import type { CartTransformManifest } from "../src/cart-transform.ts";
import type { ShopifyDiscountNode } from "../src/reconcile.ts";

type Blocks = ConvertProfile["blocks"];
type CartTransformBundle = NonNullable<
  Extract<Blocks[number], { blockType: "smart_cart_addon" }>["cartTransformBundles"]
>[number];

const bar = (
  key: string,
  thresholds: readonly number[],
  options: { enabled?: boolean } = {},
): Blocks[number] => ({
  blockType: "smart_cart_progress_bar",
  key,
  surface: "cart",
  slot: "cart_top",
  displayOrder: 0,
  enabled: options.enabled ?? true,
  currencyCode: "USD",
  tiers: thresholds.map((thresholdCents) => ({
    thresholdCents,
    rewardType: "free_shipping" as const,
    label: `Free shipping at ${thresholdCents}`,
  })),
});

const addon = (key: string, bundles: CartTransformBundle[]): Blocks[number] =>
  ({
    blockType: "smart_cart_addon",
    key,
    surface: "cart",
    slot: "cart_items",
    displayOrder: 1,
    enabled: true,
    heading: "Add on",
    variantId: "gid://shopify/ProductVariant/9",
    defaultEnabled: false,
    customAttributes: [],
    cartTransformBundles: bundles,
  }) as Blocks[number];

const bundle = (percent: number): CartTransformBundle => ({
  type: "lines_merge",
  parentVariantId: "gid://shopify/ProductVariant/100",
  title: "Starter bundle",
  components: [
    { variantId: "gid://shopify/ProductVariant/1", quantity: 1 },
    { variantId: "gid://shopify/ProductVariant/2", quantity: 1 },
  ],
  discountPercent: percent,
});

interface FakePort extends HostFunctionAdminPort {
  readonly writes: string[];
  readonly discounts: Map<string, ShopifyDiscountNode>;
  readonly transforms: Map<string, HostCartTransformNode>;
}

function fakePort(
  scopes: readonly string[] = ["write_discounts", "write_cart_transforms"],
  seed: { discounts?: ShopifyDiscountNode[]; transforms?: HostCartTransformNode[] } = {},
): FakePort {
  const discounts = new Map((seed.discounts ?? []).map((n) => [n.id, n]));
  const transforms = new Map((seed.transforms ?? []).map((n) => [n.id, n]));
  const writes: string[] = [];
  let next = 1;
  return {
    writes,
    discounts,
    transforms,
    grantedScopes: () => Promise.resolve(scopes),
    listDiscounts: () => Promise.resolve([...discounts.values()]),
    createDiscount: (config) => {
      writes.push(`create:${config.key}`);
      const id = `d${next++}`;
      discounts.set(id, {
        id,
        key: config.key,
        configDigest: config.configDigest,
        status: "ACTIVE",
        combinesWith: config.combinesWith,
        discountClasses: config.discountClasses,
      });
      return Promise.resolve();
    },
    updateDiscount: (config) => {
      writes.push(`update:${config.key}`);
      discounts.set(config.id, {
        id: config.id,
        key: config.key,
        configDigest: config.configDigest,
        status: "ACTIVE",
        combinesWith: config.combinesWith,
        discountClasses: config.discountClasses,
      });
      return Promise.resolve();
    },
    expireDiscount: (node) => {
      writes.push(`expire:${node.key}`);
      discounts.set(node.id, { ...node, status: "EXPIRED" });
      return Promise.resolve();
    },
    listCartTransforms: () => Promise.resolve([...transforms.values()]),
    createCartTransform: (manifest: CartTransformManifest) => {
      writes.push("create:transform");
      const id = `t${next++}`;
      transforms.set(id, { id, configDigest: manifest.digest });
      return Promise.resolve();
    },
    updateCartTransform: (id, manifest) => {
      writes.push("update:transform");
      transforms.set(id, { id, configDigest: manifest.digest });
      return Promise.resolve();
    },
    deleteCartTransform: (id) => {
      writes.push("delete:transform");
      transforms.delete(id);
      return Promise.resolve();
    },
  };
}

const live = (port: FakePort): string[] =>
  [...port.discounts.values()]
    .filter((n) => n.status !== "EXPIRED")
    .map((n) => n.key)
    .toSorted();

describe("reconcileProfileFunctions", () => {
  it("creates discounts and the cart transform, then converges to a no-op", async () => {
    const port = fakePort();
    const profile = { blocks: [bar("bar", [5000, 9000]), addon("addon", [bundle(10)])] };

    const first = await reconcileProfileFunctions({ profile, hostPort: port });
    expect(first.dryRun).toBe(false);
    expect(first.discounts.created).toEqual(["bar.shipping.5000", "bar.shipping.9000"]);
    expect(first.cartTransforms.created).toHaveLength(1);
    expect(live(port)).toEqual(["bar.shipping.5000", "bar.shipping.9000"]);
    expect(port.transforms.size).toBe(1);

    port.writes.length = 0;
    const second = await reconcileProfileFunctions({ profile, hostPort: port });
    expect(port.writes).toEqual([]);
    expect(second.discounts).toEqual({
      created: [],
      updated: [],
      expired: [],
      unchanged: ["bar.shipping.5000", "bar.shipping.9000"],
    });
    expect(second.cartTransforms.unchanged).toHaveLength(1);
  });

  it("updates an edited discount and an edited bundle in place", async () => {
    const port = fakePort();
    await reconcileProfileFunctions({
      profile: { blocks: [bar("bar", [5000]), addon("addon", [bundle(10)])] },
      hostPort: port,
    });
    const [discountBefore] = [...port.discounts.values()];
    const [transformBefore] = [...port.transforms.values()];
    port.writes.length = 0;

    const edited = await reconcileProfileFunctions({
      profile: { blocks: [bar("bar", [5000]), addon("addon", [bundle(25)])] },
      hostPort: port,
    });
    expect(edited.discounts.unchanged).toEqual(["bar.shipping.5000"]);
    expect(edited.cartTransforms.updated).toHaveLength(1);
    expect(port.writes).toEqual(["update:transform"]);
    expect(port.transforms.get(transformBefore!.id)?.configDigest).not.toBe(
      transformBefore!.configDigest,
    );
    expect(port.discounts.get(discountBefore!.id)?.status).toBe("ACTIVE");
  });

  it("expires removed and disabled discounts and deletes a removed cart transform: zero zombies", async () => {
    const port = fakePort();
    await reconcileProfileFunctions({
      profile: {
        blocks: [bar("bar", [5000, 9000]), bar("old", [3000]), addon("addon", [bundle(10)])],
      },
      hostPort: port,
    });
    expect(live(port)).toHaveLength(3);
    port.writes.length = 0;

    const summary = await reconcileProfileFunctions({
      profile: { blocks: [bar("bar", [5000]), bar("old", [3000], { enabled: false })] },
      hostPort: port,
    });
    expect(summary.discounts.expired).toEqual(["bar.shipping.9000", "old.shipping.3000"]);
    expect(summary.cartTransforms.deleted).toHaveLength(1);
    expect(live(port)).toEqual(["bar.shipping.5000"]);
    expect(port.transforms.size).toBe(0);
    // Removals are written before any create or update.
    expect(port.writes.slice(0, 3).toSorted()).toEqual([
      "delete:transform",
      "expire:bar.shipping.9000",
      "expire:old.shipping.3000",
    ]);
  });

  it("expires everything when the profile has no managed offers", async () => {
    const port = fakePort();
    await reconcileProfileFunctions({
      profile: { blocks: [bar("bar", [5000]), addon("addon", [bundle(10)])] },
      hostPort: port,
    });
    await reconcileProfileFunctions({ profile: { blocks: [] }, hostPort: port });
    expect(live(port)).toEqual([]);
    expect(port.transforms.size).toBe(0);
  });

  it("dry run plans the same summary and performs zero writes", async () => {
    const port = fakePort();
    const profile = { blocks: [bar("bar", [5000]), addon("addon", [bundle(10)])] };
    const planned = await reconcileProfileFunctions({ profile, hostPort: port, dryRun: true });
    expect(planned.dryRun).toBe(true);
    expect(planned.discounts.created).toEqual(["bar.shipping.5000"]);
    expect(planned.cartTransforms.created).toHaveLength(1);
    expect(port.writes).toEqual([]);
    expect(port.discounts.size).toBe(0);
    expect(port.transforms.size).toBe(0);

    const applied = await reconcileProfileFunctions({ profile, hostPort: port });
    expect({ ...applied, dryRun: true }).toEqual(planned);

    const removal = await reconcileProfileFunctions({
      profile: { blocks: [] },
      hostPort: port,
      dryRun: true,
    });
    expect(removal.discounts.expired).toEqual(["bar.shipping.5000"]);
    expect(live(port)).toEqual(["bar.shipping.5000"]);
    expect(port.transforms.size).toBe(1);
  });

  it("needs only cart-transform scope when no discounts are desired or managed", async () => {
    const port = fakePort(["write_cart_transforms"]);
    await reconcileProfileFunctions({
      profile: { blocks: [addon("addon", [bundle(10)])] },
      hostPort: port,
    });
    expect(port.transforms.size).toBe(1);
    expect(port.discounts.size).toBe(0);
  });

  it("fails closed with MissingHostScopesError before any write", async () => {
    const stale: ShopifyDiscountNode = {
      id: "d0",
      key: "removed",
      configDigest: "x",
      status: "ACTIVE",
      combinesWith: {},
    };
    const noDiscounts = fakePort(["write_cart_transforms"], { discounts: [stale] });
    const error = await reconcileProfileFunctions({
      profile: { blocks: [bar("bar", [5000])] },
      hostPort: noDiscounts,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MissingHostScopesError);
    expect((error as MissingHostScopesError).missingScopes).toEqual(["write_discounts"]);
    expect(noDiscounts.writes).toEqual([]);
    expect(noDiscounts.discounts.get("d0")?.status).toBe("ACTIVE");

    await expect(
      reconcileProfileFunctions({ profile: { blocks: [] }, hostPort: noDiscounts }),
    ).rejects.toMatchObject({ missingScopes: ["write_discounts"] });
    expect(noDiscounts.writes).toEqual([]);

    const noTransforms = fakePort(["write_discounts"]);
    const second = await reconcileProfileFunctions({
      profile: { blocks: [bar("bar", [5000]), addon("addon", [bundle(10)])] },
      hostPort: noTransforms,
      dryRun: true,
    }).catch((e: unknown) => e);
    expect((second as MissingHostScopesError).missingScopes).toEqual(["write_cart_transforms"]);
    expect(noTransforms.writes).toEqual([]);

    // No transform wanted or present: the transform scope is not required.
    await expect(
      reconcileProfileFunctions({
        profile: { blocks: [bar("bar", [5000])] },
        hostPort: fakePort(["write_discounts"]),
      }),
    ).resolves.toMatchObject({ discounts: { created: ["bar.shipping.5000"] } });
  });
});

describe("cart transform currency (H-1)", () => {
  const fixedPrice = (cents: number): CartTransformBundle => {
    const { discountPercent: _percent, ...rest } = bundle(0) as Extract<
      CartTransformBundle,
      { type: "lines_merge" }
    >;
    return { ...rest, fixedBundlePriceCents: cents };
  };
  const priced = (key: string, currencyCode: string | undefined, bundles: CartTransformBundle[]) =>
    ({
      ...addon(key, bundles),
      ...(currencyCode === undefined ? {} : { currencyCode }),
    }) as Blocks[number];
  function capturing() {
    const port = fakePort();
    const manifests: CartTransformManifest[] = [];
    const create = port.createCartTransform;
    port.createCartTransform = (manifest) => {
      manifests.push(manifest);
      return create(manifest);
    };
    return { port, manifests };
  }

  it("propagates the transform blocks' currencyCode onto the compiled manifest", async () => {
    const { port, manifests } = capturing();
    await reconcileProfileFunctions({
      profile: { blocks: [priced("a", "USD", [fixedPrice(500)]), priced("b", "USD", [bundle(5)])] },
      hostPort: port,
    });
    expect(manifests).toHaveLength(1);
    expect(manifests[0]!.currencyCode).toBe("USD");
  });

  it("ignores the currencyCode of an enabled block with no bundles, as profile validation does", async () => {
    const { port, manifests } = capturing();
    await reconcileProfileFunctions({
      profile: { blocks: [priced("a", "USD", [fixedPrice(500)]), priced("b", "EUR", [])] },
      hostPort: port,
    });
    expect(manifests).toHaveLength(1);
    expect(manifests[0]!.currencyCode).toBe("USD");
  });

  it("takes an explicit currencyCode when no block names one", async () => {
    const { port, manifests } = capturing();
    await reconcileProfileFunctions({
      profile: { blocks: [priced("a", undefined, [fixedPrice(500)])] },
      hostPort: port,
      currencyCode: "EUR",
    });
    expect(manifests[0]!.currencyCode).toBe("EUR");
  });

  it("leaves percentage-only transforms currency-free", async () => {
    const { port, manifests } = capturing();
    await reconcileProfileFunctions({
      profile: { blocks: [priced("a", undefined, [bundle(10)])] },
      hostPort: port,
    });
    expect(manifests[0]!.currencyCode).toBeUndefined();
  });

  it.each([
    [
      "conflicting block currencies",
      [priced("a", "USD", [fixedPrice(1)]), priced("b", "EUR", [bundle(5)])],
      undefined,
    ],
    ["an input currency that conflicts with a block", [priced("a", "USD", [fixedPrice(1)])], "KRW"],
    ["monetary bundles without any currency", [priced("a", undefined, [fixedPrice(1)])], undefined],
  ] as const)("fails loudly before any write on %s", async (_label, blocks, currencyCode) => {
    const { port } = capturing();
    await expect(
      reconcileProfileFunctions({
        profile: { blocks: [...blocks] },
        hostPort: port,
        ...(currencyCode === undefined ? {} : { currencyCode }),
      }),
    ).rejects.toThrow(/currenc/i);
    expect(port.writes).toEqual([]);
  });
});

describe("reconcile input guards", () => {
  const big = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...bundle(10),
      parentVariantId: `gid://shopify/ProductVariant/${1000 + i}`,
      title: `Starter bundle ${i} `.padEnd(120, "x"),
    }));

  it("measures metafield JSON in UTF-8 bytes against Shopify's 10,000-byte limit", () => {
    expect(functionMetafieldJson("a".repeat(9_998))).toHaveLength(10_000);
    expect(() => functionMetafieldJson("a".repeat(9_999))).toThrow(
      FunctionConfigurationTooLargeError,
    );
    // 3,333 three-byte characters plus two quotes is 10,001 bytes but only 3,335 UTF-16 units.
    expect(() => functionMetafieldJson("€".repeat(3_333))).toThrow(/10001 bytes/);
    expect(MAX_FUNCTION_METAFIELD_BYTES).toBe(10_000);
  });

  it("refuses an oversized cart transform configuration before any read or write", async () => {
    const port = fakePort();
    let listed = false;
    const guarded = {
      ...port,
      listCartTransforms: () => ((listed = true), port.listCartTransforms()),
    };
    await expect(
      reconcileProfileFunctions({
        profile: { blocks: [addon("addon", big(80))] },
        hostPort: guarded,
      }),
    ).rejects.toThrow(FunctionConfigurationTooLargeError);
    expect(listed).toBe(false);
    expect(port.writes).toEqual([]);
  });

  it.each([
    ["a blank", [{ id: " ", configDigest: "x" }]],
    [
      "a duplicate",
      [
        { id: "t1", configDigest: "x" },
        { id: "t1", configDigest: "y" },
      ],
    ],
  ])("refuses %s existing cart transform ID before any write", async (_label, transforms) => {
    const port = fakePort();
    port.listCartTransforms = () => Promise.resolve(transforms);
    await expect(
      reconcileProfileFunctions({
        profile: { blocks: [addon("addon", [bundle(10)])] },
        hostPort: port,
      }),
    ).rejects.toThrow(/Cart transform node ID|Duplicate cart transform/);
    expect(port.writes).toEqual([]);
  });
});
