import type { ConvertProfile } from "@archwayai/convert-config";
import { describe, expect, it } from "vitest";
import {
  reconcileProfileFunctions,
  type HostCartTransformNode,
  type HostFunctionAdminPort,
} from "../src/apply-reconciler.ts";
import type { CartTransformManifest } from "../src/cart-transform.ts";
import type { ShopifyDiscountNode } from "../src/reconcile.ts";

type Blocks = ConvertProfile["blocks"];
type Bundle = NonNullable<
  Extract<Blocks[number], { blockType: "smart_cart_addon" }>["cartTransformBundles"]
>[number];

const bar = (key: string, thresholds: readonly number[], enabled = true): Blocks[number] => ({
  blockType: "smart_cart_progress_bar",
  key,
  surface: "cart",
  slot: "cart_top",
  displayOrder: 0,
  enabled,
  currencyCode: "USD",
  tiers: thresholds.map((thresholdCents) => ({
    thresholdCents,
    rewardType: "free_shipping" as const,
    label: `Free shipping at ${thresholdCents}`,
  })),
});

/** A managed percent-discount bar: changing `percent` keeps the rule key but changes its digest (an update). */
const rewardBar = (percent: number): Blocks[number] => ({
  blockType: "smart_cart_progress_bar",
  key: "reward",
  surface: "cart",
  slot: "cart_top",
  displayOrder: 2,
  enabled: true,
  currencyCode: "USD",
  tiers: [
    {
      thresholdCents: 4000,
      rewardType: "percent_discount" as const,
      discountPercent: percent,
      label: `Save ${percent}% at 4000`,
    },
  ],
});

const bundle = (percent: number): Bundle => ({
  type: "lines_merge",
  parentVariantId: "gid://shopify/ProductVariant/100",
  title: "Starter bundle",
  components: [
    { variantId: "gid://shopify/ProductVariant/1", quantity: 1 },
    { variantId: "gid://shopify/ProductVariant/2", quantity: 1 },
  ],
  discountPercent: percent,
});

const addon = (percent: number): Blocks[number] =>
  ({
    blockType: "smart_cart_addon",
    key: "addon",
    surface: "cart",
    slot: "cart_items",
    displayOrder: 1,
    enabled: true,
    heading: "Add on",
    variantId: "gid://shopify/ProductVariant/9",
    defaultEnabled: false,
    customAttributes: [],
    cartTransformBundles: [bundle(percent)],
  }) as Blocks[number];

const BEFORE = {
  blocks: [bar("bar", [5000, 9000]), bar("old", [3000]), addon(10), rewardBar(10)],
};
// Expires bar.9000 and old.3000, creates bar.7000, keeps bar.5000, updates the managed reward discount and one
// transform, and deletes the duplicate transform.
const AFTER = {
  blocks: [bar("bar", [5000, 7000]), bar("old", [3000], false), addon(25), rewardBar(20)],
};

interface HostState {
  discounts: Map<string, ShopifyDiscountNode>;
  transforms: Map<string, HostCartTransformNode>;
  next: number;
}

const clone = (s: HostState): HostState => ({
  discounts: new Map(s.discounts),
  transforms: new Map(s.transforms),
  next: s.next,
});

type FailMode = "before_effect" | "after_effect";

/** A stateful fake host that throws on mutation number `failAt` (1-based), before or after it takes effect. */
function hostOver(
  state: HostState,
  failAt: number | undefined,
  mode: FailMode,
  counter: { mutations: number },
): HostFunctionAdminPort {
  const mutate = (effect: () => void): Promise<void> => {
    counter.mutations += 1;
    const doomed = counter.mutations === failAt;
    if (doomed && mode === "before_effect") return Promise.reject(new Error("host unavailable"));
    effect();
    return doomed ? Promise.reject(new Error("host unavailable")) : Promise.resolve();
  };
  return {
    grantedScopes: () => Promise.resolve(["write_discounts", "write_cart_transforms"]),
    listDiscounts: () => Promise.resolve([...state.discounts.values()]),
    listCartTransforms: () => Promise.resolve([...state.transforms.values()]),
    createDiscount: (config) =>
      mutate(() => {
        const id = `d${state.next++}`;
        state.discounts.set(id, { id, ...config, status: "ACTIVE" });
      }),
    updateDiscount: (config) =>
      mutate(() => state.discounts.set(config.id, { ...config, status: "ACTIVE" })),
    expireDiscount: (node) =>
      mutate(() => state.discounts.set(node.id, { ...node, status: "EXPIRED" })),
    createCartTransform: (manifest: CartTransformManifest) =>
      mutate(() => {
        const id = `t${state.next++}`;
        state.transforms.set(id, { id, configDigest: manifest.digest });
      }),
    updateCartTransform: (id, manifest) =>
      mutate(() => state.transforms.set(id, { id, configDigest: manifest.digest })),
    deleteCartTransform: (id) => mutate(() => state.transforms.delete(id)),
  };
}

async function reconcile(
  state: HostState,
  profile: { blocks: Blocks },
  failAt?: number,
  mode: FailMode = "before_effect",
) {
  const counter = { mutations: 0 };
  const run = reconcileProfileFunctions({
    profile,
    hostPort: hostOver(state, failAt, mode, counter),
  });
  return { counter, run };
}

/** Live discounts by key (with multiplicity, so duplicates show) and transforms by digest. */
const observable = (s: HostState) => ({
  liveDiscounts: [...s.discounts.values()]
    .filter((n) => n.status !== "EXPIRED")
    .map((n) => `${n.key}@${n.configDigest}`)
    .toSorted(),
  transformDigests: [...s.transforms.values()].map((n) => n.configDigest).toSorted(),
});

async function seededState(): Promise<HostState> {
  const state: HostState = { discounts: new Map(), transforms: new Map(), next: 1 };
  const { run } = await reconcile(state, BEFORE);
  await run;
  // A stray duplicate cart transform left by an earlier partial run.
  const [original] = [...state.transforms.values()];
  state.transforms.set("t_dup", { id: "t_dup", configDigest: original!.configDigest });
  return state;
}

describe("reconcileProfileFunctions partial host failure", () => {
  it("covers every mutation kind in the clean run", async () => {
    const state = clone(await seededState());
    const { counter, run } = await reconcile(state, AFTER);
    const summary = await run;
    expect(summary.discounts.expired).toHaveLength(2);
    expect(summary.discounts.created).toHaveLength(1);
    expect(summary.discounts.updated).toHaveLength(1);
    expect(summary.cartTransforms.updated).toHaveLength(1);
    expect(summary.cartTransforms.deleted).toHaveLength(1);
    expect(counter.mutations).toBe(6);
  });

  it.each(["before_effect", "after_effect"] as const)(
    "converges after a host failure at every mutation point (%s)",
    async (mode) => {
      const seed = await seededState();
      const desired = clone(seed);
      await (
        await reconcile(desired, AFTER)
      ).run;
      const expected = observable(desired);
      expect(expected.liveDiscounts).toHaveLength(3);
      expect(expected.transformDigests).toHaveLength(1);
      // Run once to learn K from a clean execution.
      const probe = clone(seed);
      const probeRun = await reconcile(probe, AFTER);
      await probeRun.run;
      const K = probeRun.counter.mutations;
      expect(K).toBe(6);

      for (let failAt = 1; failAt <= K; failAt++) {
        const state = clone(seed);
        const failing = await reconcile(state, AFTER, failAt, mode);
        await expect(failing.run, `failure at mutation ${failAt}`).rejects.toThrow(
          "host unavailable",
        );
        // The failed run stopped at the failure: nothing after it was applied.
        expect(failing.counter.mutations).toBe(failAt);

        const retry = await reconcile(state, AFTER);
        await retry.run;
        expect(observable(state), `retry after failure at ${failAt}`).toEqual(expected);
        // No duplicate live discounts and no orphaned or duplicate transform definitions.
        expect(new Set(observable(state).liveDiscounts).size).toBe(expected.liveDiscounts.length);
        expect(state.transforms.size).toBe(1);

        // And the host is now fully converged: a further run writes nothing.
        const settled = await reconcile(state, AFTER);
        await settled.run;
        expect(settled.counter.mutations).toBe(0);
      }
    },
  );

  it("converges from a failure during an initial create-only rollout", async () => {
    const empty = (): HostState => ({ discounts: new Map(), transforms: new Map(), next: 1 });
    const reference = empty();
    const probe = await reconcile(reference, BEFORE);
    await probe.run;
    const K = probe.counter.mutations;
    for (let failAt = 1; failAt <= K; failAt++) {
      for (const mode of ["before_effect", "after_effect"] as const) {
        const state = empty();
        await expect((await reconcile(state, BEFORE, failAt, mode)).run).rejects.toThrow();
        await (
          await reconcile(state, BEFORE)
        ).run;
        // after_effect: the created node is already listed, so the retry must not create it twice.
        expect(observable(state)).toEqual(observable(reference));
      }
    }
  });
});
