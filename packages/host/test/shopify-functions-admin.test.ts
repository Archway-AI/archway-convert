import { createHash } from "node:crypto";
import type { ConvertProfile } from "@archwayai/convert-config";
import {
  compileCartTransformManifest,
  compileDiscountRulesToFunctionManifest,
  MissingHostScopesError,
  reconcileProfileFunctions,
} from "@archwayai/convert-functions-bridge";
import type { AdminError, GraphqlResponse, Result } from "@archwayai/host-kit";
import { createFakeWorld } from "@archwayai/host-kit/testing";
import { describe, expect, it } from "vitest";
import { runCartTransform } from "../../../extensions/shopify-cart-transform/src/reference.ts";
import {
  cartLinesDiscountsGenerateRun,
  discountConfiguration,
} from "../../../extensions/shopify-discounts/src/reference.ts";
import {
  AUTOMATIC_APP_DISCOUNT_SEARCH,
  createShopifyFunctionAdminPort,
  createShopifyFunctionsReconciler,
  MAX_DISCOUNT_PAGES,
  ShopifyFunctionAdminError,
  type AdminGraphql,
  type TenantGrant,
} from "../src/index.ts";

const TENANT_ID = "0193f9a2-7c1e-7d4a-8b2c-1234567890ab";
const NOW = new Date("2026-12-19T12:00:00.000Z");
const PAST = "2026-12-01T00:00:00.000Z";
const TOMORROW = "2026-12-20T12:00:00.000Z";
const ALL_SCOPES = ["read_discounts", "write_discounts", "write_cart_transforms"];

type Blocks = ConvertProfile["blocks"];
const SHIP = "ship.shipping.5000";
const OLD = "old.shipping.3000";

const bar = (
  key: string,
  thresholdCents: number,
  enabled = true,
  label = "Free shipping",
): Blocks[number] => ({
  blockType: "smart_cart_progress_bar",
  key,
  surface: "cart",
  slot: "cart_top",
  displayOrder: 0,
  enabled,
  currencyCode: "USD",
  tiers: [{ thresholdCents, rewardType: "free_shipping", label }],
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
    cartTransformBundles: [
      {
        type: "lines_merge",
        parentVariantId: "gid://shopify/ProductVariant/100",
        title: "Starter bundle",
        components: [
          { variantId: "gid://shopify/ProductVariant/1", quantity: 1 },
          { variantId: "gid://shopify/ProductVariant/2", quantity: 1 },
        ],
        discountPercent: percent,
      },
    ],
  }) as Blocks[number];

const discountManifest = (key: string, thresholdCents: number) =>
  compileDiscountRulesToFunctionManifest(
    [{ type: "free_shipping", key, currencyCode: "USD", thresholdCents }],
    "shopify_function",
  );

interface StoredDiscount {
  id: string;
  title: string;
  status: "ACTIVE" | "SCHEDULED" | "EXPIRED";
  combinesWith: Record<string, boolean>;
  discountClasses: string[];
  functionId: string;
  metafield: string | null;
  /** Defaults follow `status` when a test seeds a node without explicit times. */
  startsAt?: string;
  endsAt?: string | null;
}

interface StoredTransform {
  id: string;
  functionId: string;
  metafield: string | null;
}

interface Call {
  readonly op: string;
  readonly query: string;
  readonly variables: Record<string, unknown>;
  readonly token: string;
}

const ok = (data: unknown): Result<GraphqlResponse, AdminError> => ({
  ok: true,
  value: { data },
});

const done = (root: string, extra: Record<string, unknown> = {}) =>
  ok({ [root]: { ...extra, userErrors: [] } });

const userError = (root: string, field: string, message: string) =>
  ok({
    [root]: { userErrors: [{ field: ["automaticAppDiscount", field], message, code: "INVALID" }] },
  });

/** Shopify's schedule rules: SCHEDULED before `startsAt`, EXPIRED once `endsAt` has passed, ACTIVE in between. */
function scheduleStatus(startsAt: string, endsAt: string | null, nowMs: number) {
  if (Date.parse(startsAt) > nowMs) return "SCHEDULED" as const;
  if (endsAt !== null && Date.parse(endsAt) <= nowMs) return "EXPIRED" as const;
  return "ACTIVE" as const;
}

/** Fills a seeded node's missing `startsAt`/`endsAt` so they agree with its seeded `status`. */
function scheduleOf(d: StoredDiscount): { startsAt: string; endsAt: string | null } {
  d.startsAt ??= d.status === "SCHEDULED" ? TOMORROW : PAST;
  if (d.endsAt === undefined) d.endsAt = d.status === "EXPIRED" ? PAST : null;
  return { startsAt: d.startsAt, endsAt: d.endsAt };
}

/** A tiny in-memory Shopify Admin keyed by operation name. It never touches the network. */
function fakeShopify(options: { scopes?: string[]; pageSize?: number } = {}) {
  const discounts = new Map<string, StoredDiscount>();
  const transforms = new Map<string, StoredTransform>();
  const calls: Call[] = [];
  const overrides = new Map<string, () => Result<GraphqlResponse, AdminError>>();
  let next = 1;
  const pageSize = options.pageSize ?? 50;

  const admin: AdminGraphql = async (_host, _shop, token, query, variables = {}) => {
    const op = /(?:query|mutation) (\w+)/.exec(query)![1]!;
    calls.push({ op, query, variables, token: token.reveal() });
    const override = overrides.get(op);
    if (override) return override();
    switch (op) {
      case "ConvertGrantedScopes":
        return ok({
          currentAppInstallation: {
            accessScopes: (options.scopes ?? ALL_SCOPES).map((handle) => ({ handle })),
          },
        });
      case "ConvertDiscounts": {
        // Shopify's documented search for automatic app discounts; anything else is not a supported filter.
        if (variables["query"] !== "method:automatic discount_type:app") {
          return { ok: true, value: { data: null, errors: [{ message: "unsupported search" }] } };
        }
        const all = [...discounts.values()];
        const start = variables["cursor"] ? Number(variables["cursor"]) : 0;
        const slice = all.slice(start, start + pageSize);
        return ok({
          discountNodes: {
            nodes: slice.map((d) => ({
              id: d.id,
              discount: {
                title: d.title,
                status: d.status,
                startsAt: scheduleOf(d).startsAt,
                combinesWith: d.combinesWith,
                discountClasses: d.discountClasses,
                appDiscountType: { functionId: d.functionId },
              },
              metafield: d.metafield === null ? null : { value: d.metafield },
            })),
            pageInfo: {
              hasNextPage: start + pageSize < all.length,
              endCursor: String(start + slice.length),
            },
          },
        });
      }
      case "ConvertDiscountCreate": {
        const input = variables["automaticAppDiscount"] as Record<string, unknown>;
        const id = `gid://shopify/DiscountAutomaticNode/${next++}`;
        const [metafield] = input["metafields"] as { value: string }[];
        const startsAt = input["startsAt"] as string;
        discounts.set(id, {
          id,
          title: input["title"] as string,
          status: scheduleStatus(startsAt, null, NOW.getTime()),
          startsAt,
          endsAt: null,
          combinesWith: input["combinesWith"] as Record<string, boolean>,
          discountClasses: input["discountClasses"] as string[],
          functionId: "fn-convert",
          metafield: metafield!.value,
        });
        return done("discountAutomaticAppCreate", { automaticAppDiscount: { discountId: id } });
      }
      case "ConvertDiscountUpdate": {
        const d = discounts.get(variables["id"] as string)!;
        const input = variables["automaticAppDiscount"] as Record<string, unknown>;
        const current = scheduleOf(d);
        const startsAt = "startsAt" in input ? (input["startsAt"] as string) : current.startsAt;
        const endsAt = "endsAt" in input ? (input["endsAt"] as string | null) : current.endsAt;
        if (endsAt !== null && Date.parse(endsAt) < Date.parse(startsAt)) {
          return userError(
            "discountAutomaticAppUpdate",
            "endsAt",
            "Ends at must be after starts at",
          );
        }
        d.startsAt = startsAt;
        d.endsAt = endsAt;
        d.status = scheduleStatus(startsAt, endsAt, NOW.getTime());
        if (input["combinesWith"])
          d.combinesWith = input["combinesWith"] as Record<string, boolean>;
        if (input["discountClasses"]) d.discountClasses = input["discountClasses"] as string[];
        if (input["title"]) d.title = input["title"] as string;
        return done("discountAutomaticAppUpdate", { automaticAppDiscount: { discountId: d.id } });
      }
      case "ConvertFunctionMetafield": {
        for (const m of variables["metafields"] as { ownerId: string; value: string }[]) {
          const owner = discounts.get(m.ownerId) ?? transforms.get(m.ownerId);
          owner!.metafield = m.value;
        }
        return done("metafieldsSet", { metafields: [{ id: "m" }] });
      }
      case "ConvertCartTransforms":
        return ok({
          cartTransforms: {
            nodes: [...transforms.values()].map((t) => ({
              id: t.id,
              functionId: t.functionId,
              metafield: t.metafield === null ? null : { value: t.metafield },
            })),
            pageInfo: { hasNextPage: false },
          },
        });
      case "ConvertCartTransformCreate": {
        const id = `gid://shopify/CartTransform/${next++}`;
        const [metafield] = variables["metafields"] as { value: string }[];
        transforms.set(id, { id, functionId: "fn-transform", metafield: metafield!.value });
        return done("cartTransformCreate", { cartTransform: { id } });
      }
      case "ConvertCartTransformDelete":
        transforms.delete(variables["id"] as string);
        return done("cartTransformDelete", { deletedId: variables["id"] });
      default:
        throw new Error(`unexpected operation ${op}`);
    }
  };

  return { admin, calls, discounts, transforms, overrides, ops: () => calls.map((c) => c.op) };
}

async function shopifyGrant(kind: "shopify" | "commerce" = "shopify") {
  const world = createFakeWorld(kind);
  const installed = await world.installShop(0);
  const grant: TenantGrant = {
    host: world.host,
    shop: installed.shop,
    grant: { tenant: installed.tenant, app: installed.app },
  };
  return { world, grant };
}

async function setup(options: { scopes?: string[]; pageSize?: number } = {}) {
  const { world, grant } = await shopifyGrant();
  const shopify = fakeShopify(options);
  const deps = {
    resolveGrant: async (tenantId: string) => (tenantId === TENANT_ID ? grant : undefined),
    custody: world.custody,
    admin: shopify.admin,
    now: () => NOW,
  };
  const port = createShopifyFunctionAdminPort({ ...deps, tenantId: TENANT_ID });
  const reconcile = createShopifyFunctionsReconciler(deps);
  return { world, grant, shopify, port, reconcile };
}

function seedForeignDiscount(shopify: ReturnType<typeof fakeShopify>, id: string) {
  shopify.discounts.set(id, {
    id,
    title: "Another app's discount",
    status: "ACTIVE",
    combinesWith: {},
    discountClasses: ["ORDER"],
    functionId: "fn-other",
    metafield: null,
  });
}

describe("createShopifyFunctionAdminPort", () => {
  it("reads granted scopes with the custody token", async () => {
    const { port, shopify, world, grant } = await setup();
    expect(await port.grantedScopes()).toEqual(ALL_SCOPES);
    const held = await world.custody.get(grant.grant);
    expect(shopify.calls[0]!.token).toBe(held?.accessToken.reveal());
  });

  it("creates an automatic app discount with the manifest metafield and function handle", async () => {
    const { port, shopify } = await setup();
    const manifest = discountManifest("ship", 5000);
    await port.createDiscount({
      key: "ship",
      manifest,
      configDigest: manifest.digest,
      combinesWith: { orderDiscounts: true, productDiscounts: false, shippingDiscounts: false },
      discountClasses: ["SHIPPING"],
    });
    expect(shopify.calls[0]).toMatchObject({
      op: "ConvertDiscountCreate",
      variables: {
        automaticAppDiscount: {
          title: "Archway Convert: ship",
          functionHandle: "convert-discounts",
          startsAt: NOW.toISOString(),
          discountClasses: ["SHIPPING"],
          combinesWith: { orderDiscounts: true, productDiscounts: false, shippingDiscounts: false },
          metafields: [
            {
              namespace: "$app:convert",
              key: "function-configuration",
              type: "json",
              value: JSON.stringify({ manifest, tags: [], collectionIds: [] }),
            },
          ],
        },
      },
    });
    const listed = await port.listDiscounts();
    expect(listed).toEqual([
      {
        id: expect.stringMatching(/^gid:\/\/shopify\/DiscountAutomaticNode\//),
        key: "ship",
        configDigest: manifest.digest,
        status: "ACTIVE",
        combinesWith: { orderDiscounts: true, productDiscounts: false, shippingDiscounts: false },
        discountClasses: ["SHIPPING"],
      },
    ]);
  });

  it("writes the manifest before reactivating a discount (endsAt: null)", async () => {
    const { port, shopify } = await setup();
    const manifest = discountManifest("ship", 7000);
    shopify.discounts.set("gid://shopify/DiscountAutomaticNode/1", {
      id: "gid://shopify/DiscountAutomaticNode/1",
      title: "old",
      status: "EXPIRED",
      combinesWith: {},
      discountClasses: [],
      functionId: "fn-convert",
      metafield: null,
    });
    await port.updateDiscount({
      id: "gid://shopify/DiscountAutomaticNode/1",
      key: "ship",
      manifest,
      configDigest: manifest.digest,
      combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
      discountClasses: ["SHIPPING"],
    });
    expect(shopify.ops()).toEqual(["ConvertFunctionMetafield", "ConvertDiscountUpdate"]);
    expect(shopify.calls[0]!.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/DiscountAutomaticNode/1",
          namespace: "$app:convert",
          key: "function-configuration",
          type: "json",
          value: JSON.stringify({ manifest, tags: [], collectionIds: [] }),
        },
      ],
    });
    expect(shopify.calls[1]!.variables).toEqual({
      id: "gid://shopify/DiscountAutomaticNode/1",
      automaticAppDiscount: {
        title: "Archway Convert: ship",
        discountClasses: ["SHIPPING"],
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
        // Never listed by this port, so its schedule is unknown: it is started now to be live now.
        startsAt: NOW.toISOString(),
        endsAt: null,
      },
    });
    expect(shopify.discounts.get("gid://shopify/DiscountAutomaticNode/1")!.status).toBe("ACTIVE");
  });

  it("never reactivates when the manifest write is refused", async () => {
    const { port, shopify } = await setup();
    shopify.overrides.set("ConvertFunctionMetafield", () => ({
      ok: true,
      value: { data: { metafieldsSet: { userErrors: [{ message: "nope" }] } } },
    }));
    const manifest = discountManifest("ship", 7000);
    await expect(
      port.updateDiscount({
        id: "gid://shopify/DiscountAutomaticNode/1",
        key: "ship",
        manifest,
        configDigest: manifest.digest,
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
        discountClasses: ["SHIPPING"],
      }),
    ).rejects.toMatchObject({ reason: "refused" });
    expect(shopify.ops()).toEqual(["ConvertFunctionMetafield"]);
  });

  it("expires a discount by ending it now", async () => {
    const { port, shopify } = await setup();
    shopify.discounts.set("d1", {
      id: "d1",
      title: "x",
      status: "ACTIVE",
      combinesWith: {},
      discountClasses: [],
      functionId: "f",
      metafield: null,
    });
    await port.expireDiscount({
      id: "d1",
      key: "ship",
      configDigest: "a".repeat(64),
      status: "ACTIVE",
      combinesWith: {},
    });
    expect(shopify.calls[0]).toMatchObject({ op: "ConvertDiscountUpdate" });
    expect(shopify.calls[0]!.variables).toEqual({
      id: "d1",
      automaticAppDiscount: { endsAt: NOW.toISOString() },
    });
    expect(shopify.discounts.get("d1")!.status).toBe("EXPIRED");
  });

  it("lists discounts with Shopify's documented automatic app search, never type:automatic_app", async () => {
    const { port, shopify } = await setup({ pageSize: 1 });
    seedForeignDiscount(shopify, "f1");
    seedForeignDiscount(shopify, "f2");
    await port.listDiscounts();
    expect(AUTOMATIC_APP_DISCOUNT_SEARCH).toBe("method:automatic discount_type:app");
    const lists = shopify.calls.filter((c) => c.op === "ConvertDiscounts");
    expect(lists).toHaveLength(2);
    for (const call of lists) {
      expect(call.variables["query"]).toBe("method:automatic discount_type:app");
      expect(call.query).toContain("query: $query");
      expect(call.query).toContain("startsAt");
      expect(call.query).not.toContain("type:automatic_app");
      expect(JSON.stringify(call.variables)).not.toContain("type:automatic_app");
    }
  });

  it("fails closed when a Convert discount's startsAt is unreadable", async () => {
    const { port, shopify } = await setup();
    shopify.discounts.set("d", {
      id: "d",
      title: "x",
      status: "ACTIVE",
      startsAt: "not-a-date",
      combinesWith: {},
      discountClasses: [],
      functionId: "f",
      metafield: JSON.stringify({ manifest: discountManifest("ship", 1) }),
    });
    await expect(port.listDiscounts()).rejects.toMatchObject({ reason: "invalid_response" });
  });

  it("enforces Shopify's schedule invariants in the fake Admin", async () => {
    const { shopify, world, grant } = await setup();
    const token = (await world.custody.get(grant.grant))!.accessToken;
    const update = (automaticAppDiscount: Record<string, unknown>) =>
      shopify.admin(grant.host, grant.shop, token, "mutation ConvertDiscountUpdate { x }", {
        id: "d",
        automaticAppDiscount,
      });
    shopify.discounts.set("d", {
      id: "d",
      title: "x",
      status: "SCHEDULED",
      startsAt: TOMORROW,
      endsAt: null,
      combinesWith: {},
      discountClasses: [],
      functionId: "f",
      metafield: null,
    });
    // endsAt before startsAt is a userError, and nothing changes.
    const refused = await update({ endsAt: NOW.toISOString() });
    expect(refused).toMatchObject({
      ok: true,
      value: {
        data: {
          discountAutomaticAppUpdate: {
            userErrors: [{ field: ["automaticAppDiscount", "endsAt"] }],
          },
        },
      },
    });
    expect(shopify.discounts.get("d")).toMatchObject({ status: "SCHEDULED", endsAt: null });
    // endsAt: null keeps a future start SCHEDULED.
    await update({ endsAt: null });
    expect(shopify.discounts.get("d")!.status).toBe("SCHEDULED");
    // startsAt <= now with no end is ACTIVE.
    await update({ startsAt: NOW.toISOString(), endsAt: null });
    expect(shopify.discounts.get("d")!.status).toBe("ACTIVE");
    // endsAt <= now and >= startsAt is EXPIRED.
    await update({ endsAt: NOW.toISOString() });
    expect(shopify.discounts.get("d")!.status).toBe("EXPIRED");
  });

  it("starts a SCHEDULED discount now when updating it, and leaves a started one's startsAt alone", async () => {
    const { port, shopify } = await setup();
    const manifest = discountManifest("ship", 5000);
    const seed = (id: string, status: StoredDiscount["status"], startsAt: string) =>
      shopify.discounts.set(id, {
        id,
        title: "Archway Convert: ship",
        status,
        startsAt,
        endsAt: status === "EXPIRED" ? PAST : null,
        combinesWith: {},
        discountClasses: ["SHIPPING"],
        functionId: "fn-convert",
        metafield: JSON.stringify({ manifest }),
      });
    seed("scheduled", "SCHEDULED", TOMORROW);
    seed("expired", "EXPIRED", "2026-11-01T00:00:00.000Z");
    await port.listDiscounts();
    const config = {
      key: "ship",
      manifest,
      configDigest: manifest.digest,
      combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
      discountClasses: ["SHIPPING" as const],
    };
    shopify.calls.length = 0;
    await port.updateDiscount({ ...config, id: "scheduled" });
    expect(shopify.calls.at(-1)!.variables).toMatchObject({
      automaticAppDiscount: { startsAt: NOW.toISOString(), endsAt: null },
    });
    expect(shopify.discounts.get("scheduled")!.status).toBe("ACTIVE");
    await port.updateDiscount({ ...config, id: "expired" });
    const reactivate = shopify.calls.at(-1)!.variables["automaticAppDiscount"] as object;
    expect(reactivate).not.toHaveProperty("startsAt");
    expect(reactivate).toMatchObject({ endsAt: null });
    expect(shopify.discounts.get("expired")).toMatchObject({
      status: "ACTIVE",
      startsAt: "2026-11-01T00:00:00.000Z",
    });
  });

  it("expires a SCHEDULED discount by starting and ending it now", async () => {
    const { port, shopify } = await setup();
    shopify.discounts.set("s1", {
      id: "s1",
      title: "x",
      status: "SCHEDULED",
      startsAt: TOMORROW,
      endsAt: null,
      combinesWith: {},
      discountClasses: [],
      functionId: "f",
      metafield: null,
    });
    await port.expireDiscount({
      id: "s1",
      key: "ship",
      configDigest: "a".repeat(64),
      status: "SCHEDULED",
      combinesWith: {},
    });
    expect(shopify.calls[0]).toMatchObject({
      op: "ConvertDiscountUpdate",
      variables: {
        id: "s1",
        automaticAppDiscount: { startsAt: NOW.toISOString(), endsAt: NOW.toISOString() },
      },
    });
    expect(shopify.discounts.get("s1")).toMatchObject({
      status: "EXPIRED",
      startsAt: NOW.toISOString(),
      endsAt: NOW.toISOString(),
    });
  });

  it("ignores automatic discounts that carry no valid Convert manifest", async () => {
    const { port, shopify } = await setup();
    seedForeignDiscount(shopify, "foreign-1");
    shopify.discounts.set("foreign-2", {
      id: "foreign-2",
      title: "tampered",
      status: "ACTIVE",
      combinesWith: {},
      discountClasses: [],
      functionId: "fn",
      metafield: JSON.stringify({
        manifest: { ...discountManifest("x", 100), digest: "0".repeat(64) },
      }),
    });
    shopify.discounts.set("foreign-3", {
      id: "foreign-3",
      title: "not json",
      status: "ACTIVE",
      combinesWith: {},
      discountClasses: [],
      functionId: "fn",
      metafield: "{",
    });
    const two = compileDiscountRulesToFunctionManifest(
      [
        { type: "free_shipping", key: "a", currencyCode: "USD", thresholdCents: 1 },
        { type: "free_shipping", key: "b", currencyCode: "USD", thresholdCents: 2 },
      ],
      "shopify_function",
    );
    shopify.discounts.set("foreign-4", {
      id: "foreign-4",
      title: "multi-rule",
      status: "ACTIVE",
      combinesWith: {},
      discountClasses: [],
      functionId: "fn",
      metafield: JSON.stringify({ manifest: two }),
    });
    expect(await port.listDiscounts()).toEqual([]);
  });

  it("pages discounts and fails closed past the page cap", async () => {
    const { port, shopify } = await setup({ pageSize: 1 });
    for (let i = 0; i < MAX_DISCOUNT_PAGES; i++) seedForeignDiscount(shopify, `f${i}`);
    expect(await port.listDiscounts()).toEqual([]);
    expect(shopify.ops().filter((op) => op === "ConvertDiscounts")).toHaveLength(
      MAX_DISCOUNT_PAGES,
    );
    seedForeignDiscount(shopify, "one-too-many");
    shopify.calls.length = 0;
    await expect(port.listDiscounts()).rejects.toMatchObject({ reason: "pagination_exceeded" });
    expect(shopify.ops()).toHaveLength(MAX_DISCOUNT_PAGES);
  });

  it("creates, lists, updates and deletes the Convert cart transform", async () => {
    const { port, shopify } = await setup();
    const manifest = compileCartTransformManifest([
      {
        type: "line_update",
        variantId: "gid://shopify/ProductVariant/5",
        pricing: { percentOfEligibleSubtotalBps: 250 },
      },
    ]);
    await port.createCartTransform(manifest);
    expect(shopify.calls[0]).toMatchObject({
      op: "ConvertCartTransformCreate",
      variables: {
        functionHandle: "convert-cart-transform",
        blockOnFailure: false,
        metafields: [
          {
            namespace: "$app:convert",
            key: "cart-transform-configuration",
            type: "json",
            value: JSON.stringify(manifest),
          },
        ],
      },
    });
    shopify.transforms.set("foreign", { id: "foreign", functionId: "other", metafield: null });
    const [node, ...rest] = await port.listCartTransforms();
    expect(rest).toEqual([]);
    expect(node).toEqual({ id: expect.any(String), configDigest: manifest.digest });

    const next = compileCartTransformManifest([
      {
        type: "line_update",
        variantId: "gid://shopify/ProductVariant/5",
        pricing: { percentOfEligibleSubtotalBps: 500 },
      },
    ]);
    await port.updateCartTransform(node!.id, next);
    expect(shopify.calls.at(-1)).toMatchObject({
      op: "ConvertFunctionMetafield",
      variables: {
        metafields: [{ ownerId: node!.id, key: "cart-transform-configuration", type: "json" }],
      },
    });
    expect(await port.listCartTransforms()).toEqual([{ id: node!.id, configDigest: next.digest }]);
    await port.deleteCartTransform(node!.id);
    expect(shopify.calls.at(-1)).toMatchObject({
      op: "ConvertCartTransformDelete",
      variables: { id: node!.id },
    });
    expect(shopify.transforms.has("foreign")).toBe(true);
  });

  it("fails closed when cart transforms do not fit in one page", async () => {
    const { port, shopify } = await setup();
    shopify.overrides.set("ConvertCartTransforms", () => ({
      ok: true,
      value: { data: { cartTransforms: { nodes: [], pageInfo: { hasNextPage: true } } } },
    }));
    await expect(port.listCartTransforms()).rejects.toMatchObject({
      reason: "pagination_exceeded",
    });
  });

  it.each([
    [
      "userErrors",
      { data: { cartTransformDelete: { userErrors: [{ message: "no" }] } } },
      "refused",
    ],
    [
      "PENDING_APPROVAL",
      {
        data: {
          cartTransformDelete: { userErrors: [{ code: "PENDING_APPROVAL", message: "wait" }] },
        },
        extensions: { governance: [{ requestId: "r1" }] },
      },
      "pending_approval",
    ],
    ["missing payload", { data: {} }, "refused"],
  ] as const)("refuses a mutation with %s", async (_label, value, reason) => {
    const { port, shopify } = await setup();
    shopify.overrides.set("ConvertCartTransformDelete", () => ({ ok: true, value }));
    const error = await port.deleteCartTransform("t1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShopifyFunctionAdminError);
    expect(error).toMatchObject({ reason });
  });

  it("maps transport, GraphQL, unknown tenant and missing token failures without leaking the token", async () => {
    const { port, shopify, world, grant } = await setup();
    const token = (await world.custody.get(grant.grant))!.accessToken.reveal();
    for (const [result, reason] of [
      [{ ok: false, error: { kind: "http", status: 500 } }, "http_error"],
      [{ ok: false, error: { kind: "network", message: token } }, "network_error"],
      [{ ok: true, value: { data: null, errors: [{ message: token }] } }, "graphql_error"],
      [{ ok: true, value: { data: { currentAppInstallation: {} } } }, "invalid_response"],
    ] as const) {
      shopify.overrides.set(
        "ConvertGrantedScopes",
        () => result as Result<GraphqlResponse, AdminError>,
      );
      const error = (await port.grantedScopes().catch((e: unknown) => e)) as Error;
      expect(error).toMatchObject({ reason });
      expect(error.message).not.toContain(token);
    }
    const stranger = createShopifyFunctionAdminPort({
      tenantId: "00000000-0000-4000-8000-000000000000",
      resolveGrant: async () => undefined,
      custody: world.custody,
      admin: shopify.admin,
    });
    await expect(stranger.grantedScopes()).rejects.toMatchObject({ reason: "unknown_tenant" });
    const tokenless = createShopifyFunctionAdminPort({
      tenantId: TENANT_ID,
      resolveGrant: async () => grant,
      custody: { get: async () => undefined },
      admin: shopify.admin,
    });
    await expect(tokenless.listCartTransforms()).rejects.toMatchObject({ reason: "no_token" });
  });

  it("refuses a Convert-managed discount whose status it cannot read", async () => {
    const { port, shopify } = await setup();
    shopify.discounts.set("d", {
      id: "d",
      title: "x",
      status: "PAUSED" as "ACTIVE",
      combinesWith: {},
      discountClasses: [],
      functionId: "f",
      metafield: JSON.stringify({ manifest: discountManifest("ship", 1) }),
    });
    await expect(port.listDiscounts()).rejects.toMatchObject({ reason: "invalid_response" });
  });
});

/** The input Shopify builds for a Function: `$tags` and `$collectionIds` come from the stored JSON's top level. */
function storedConfig(metafield: string | null | undefined) {
  const jsonValue = JSON.parse(metafield!) as Record<string, unknown>;
  const tags = Array.isArray(jsonValue["tags"]) ? (jsonValue["tags"] as string[]) : [];
  const collectionIds = Array.isArray(jsonValue["collectionIds"])
    ? (jsonValue["collectionIds"] as string[])
    : [];
  return { jsonValue, tags, collectionIds };
}

const usd = (amount: string) => ({ amount, currencyCode: "USD" });

function transformLine(id: string, amount: string, tags: readonly string[], tagged: boolean) {
  return {
    id: `line-${id}`,
    quantity: 1,
    cost: { amountPerQuantity: usd(amount), totalAmount: usd(amount) },
    merchandise: {
      __typename: "ProductVariant",
      id,
      product: { id: `product-${id}`, hasTags: tags.map((tag) => ({ tag, hasTag: tagged })) },
    },
  };
}

function discountInput(
  metafield: string | null | undefined,
  lines: readonly {
    id: string;
    quantity: number;
    amount: string;
    tagged?: boolean;
    inCollection?: boolean;
  }[],
) {
  const { jsonValue, tags, collectionIds } = storedConfig(metafield);
  let subtotal = 0;
  return {
    discount: { metafield: { jsonValue } },
    cart: {
      cost: {
        subtotalAmount: usd(
          (lines.reduce((sum, l) => (subtotal = sum + l.quantity * Number(l.amount)), 0),
          subtotal).toFixed(2),
        ),
      },
      lines: lines.map((l) => ({
        id: `line-${l.id}`,
        quantity: l.quantity,
        cost: { amountPerQuantity: usd(l.amount) },
        merchandise: {
          __typename: "ProductVariant" as const,
          id: l.id,
          product: {
            id: `product-${l.id}`,
            hasTags: tags.map((tag) => ({ tag, hasTag: l.tagged === true })),
            inCollections: collectionIds.map((collectionId) => ({
              collectionId,
              isMember: l.inCollection === true,
            })),
          },
        },
      })),
    },
  };
}

const discountConfig = (manifest: ReturnType<typeof discountManifest>) => ({
  key: manifest.rules[0]!.key,
  manifest,
  configDigest: manifest.digest,
  combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
  discountClasses: ["ORDER" as const],
});

describe("Function metafield contract parity", () => {
  it("stores the cart transform manifest at the top level, which the Function runs", async () => {
    const { port, shopify } = await setup();
    const manifest = compileCartTransformManifest([
      {
        type: "lines_merge",
        parentVariantId: "parent",
        title: "Pair",
        discountPercent: 10,
        components: [
          { variantId: "a", quantity: 1 },
          { variantId: "b", quantity: 1 },
        ],
      },
    ]);
    await port.createCartTransform(manifest);
    const [stored] = [...shopify.transforms.values()];
    const { jsonValue, tags } = storedConfig(stored!.metafield);
    expect(jsonValue).toEqual(JSON.parse(JSON.stringify(manifest)));
    expect(Object.keys(jsonValue).toSorted()).toEqual(["digest", "rules", "schemaVersion", "tags"]);
    const result = runCartTransform({
      cart: {
        lines: [transformLine("a", "10.00", tags, false), transformLine("b", "5.00", tags, false)],
      },
      cartTransform: { metafield: { jsonValue } },
    });
    expect(result.operations).toEqual([
      {
        linesMerge: {
          parentVariantId: "parent",
          title: "Pair",
          price: { percentageDecrease: { value: "10" } },
          cartLines: [
            { cartLineId: "line-a", quantity: 1 },
            { cartLineId: "line-b", quantity: 1 },
          ],
          attributes: [],
        },
      },
    ]);
    // The previous `{ manifest }` wrapper never reached the Function's parser: the cart was left unchanged.
    const legacy = runCartTransform({
      cart: {
        lines: [transformLine("a", "10.00", [], false), transformLine("b", "5.00", [], false)],
      },
      cartTransform: { metafield: { jsonValue: { manifest: jsonValue } } },
    });
    expect(legacy.operations).toEqual([]);
  });

  it("exposes mixAndMatch tags as the top-level $tags input variable", async () => {
    const { port, shopify } = await setup();
    const manifest = compileCartTransformManifest([
      {
        type: "lines_merge",
        parentVariantId: "parent",
        title: "Tagged",
        discountPercent: 5,
        mixAndMatch: { tags: ["bundle-me"], quantity: 2 },
      },
    ]);
    await port.createCartTransform(manifest);
    const { jsonValue, tags } = storedConfig([...shopify.transforms.values()][0]!.metafield);
    expect(tags).toEqual(["bundle-me"]);
    const result = runCartTransform({
      cart: {
        lines: [transformLine("a", "10.00", tags, true), transformLine("b", "5.00", tags, true)],
      },
      cartTransform: { metafield: { jsonValue } },
    });
    expect(result.operations).toEqual([
      expect.objectContaining({
        linesMerge: expect.objectContaining({ parentVariantId: "parent", title: "Tagged" }),
      }),
    ]);
  });

  it("stores a plain tiered_spend discount with empty filter variables, which the Function runs", async () => {
    const { port, shopify } = await setup();
    const manifest = compileDiscountRulesToFunctionManifest(
      [
        {
          type: "tiered_spend",
          key: "spend",
          currencyCode: "USD",
          discountClass: "order",
          tiers: [
            {
              thresholdCents: 1000,
              rewardType: "percent_discount",
              discountPercent: 10,
              label: "Save",
            },
          ],
        },
      ],
      "shopify_function",
    );
    await port.createDiscount(discountConfig(manifest));
    const stored = [...shopify.discounts.values()][0]!.metafield;
    expect(storedConfig(stored).jsonValue).toEqual(
      JSON.parse(JSON.stringify({ manifest, tags: [], collectionIds: [] })),
    );
    const out = cartLinesDiscountsGenerateRun(
      discountInput(stored, [{ id: "a", quantity: 3, amount: "10.00" }]),
    );
    expect(out.operations).toEqual([
      {
        orderDiscountsAdd: {
          selectionStrategy: "FIRST",
          candidates: [
            {
              message: "Save",
              targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
              value: { fixedAmount: { amount: "3.00" } },
            },
          ],
        },
      },
    ]);
  });

  it.each([
    [
      "excludedTags",
      {
        type: "tiered_spend",
        key: "filtered",
        currencyCode: "USD",
        discountClass: "order",
        excludedTags: ["card", "gift"],
        tiers: [
          {
            thresholdCents: 1000,
            rewardType: "percent_discount",
            discountPercent: 10,
            label: "Save",
          },
        ],
      },
      { tags: ["card", "gift"], collectionIds: [] },
    ],
    [
      "requiredTag and requiredCollectionId",
      {
        type: "quantity_break",
        key: "bulk",
        message: "Buy 2 save 20%",
        currencyCode: "USD",
        requiredTag: "bulk",
        requiredCollectionId: "gid://shopify/Collection/7",
        scope: "per_variant",
        tiers: [{ minQuantity: 2, percentOff: 20 }],
      },
      { tags: ["bulk"], collectionIds: ["gid://shopify/Collection/7"] },
    ],
  ] as const)(
    "stores %s as top-level $tags and $collectionIds the Function needs",
    async (_label, rule, filters) => {
      const { port, shopify } = await setup();
      const manifest = compileDiscountRulesToFunctionManifest([rule as never], "shopify_function");
      await port.createDiscount(discountConfig(manifest));
      const stored = [...shopify.discounts.values()][0]!.metafield;
      const { jsonValue } = storedConfig(stored);
      expect({ tags: jsonValue["tags"], collectionIds: jsonValue["collectionIds"] }).toEqual(
        filters,
      );
      const reference = discountConfiguration(manifest);
      expect(filters).toEqual({ tags: reference.tags, collectionIds: reference.collectionIds });

      const cart = [
        {
          id: "a",
          quantity: 2,
          amount: "20.00",
          tagged: rule.type === "quantity_break",
          inCollection: true,
        },
        { id: "b", quantity: 1, amount: "10.00" },
      ];
      const out = cartLinesDiscountsGenerateRun(discountInput(stored, cart));
      expect(out.operations.length).toBeGreaterThan(0);
      // Without the top-level variables Shopify resolves `$tags`/`$collectionIds` to [] and the Function bails.
      const legacy = cartLinesDiscountsGenerateRun(
        discountInput(JSON.stringify({ manifest }), cart),
      );
      expect(legacy.operations).toEqual([]);
    },
  );

  it("collects filter variables only from enabled rules, sorted and unique", async () => {
    const { port, shopify } = await setup();
    const bxgy = (enabled: boolean) =>
      compileDiscountRulesToFunctionManifest(
        [
          {
            type: "bxgy",
            key: "bxgy",
            message: "Buy one get one",
            currencyCode: "USD",
            enabled,
            buyQuantity: 1,
            getQuantity: 1,
            discountPercent: 100,
            excludedTag: "zeta",
            buyFilter: { requiredTag: "alpha", requiredCollectionId: "gid://shopify/Collection/2" },
            getFilter: { requiredTag: "alpha", requiredCollectionId: "gid://shopify/Collection/1" },
          },
        ],
        "shopify_function",
      );
    for (const [enabled, tags, collectionIds] of [
      [true, ["alpha", "zeta"], ["gid://shopify/Collection/1", "gid://shopify/Collection/2"]],
      [false, [], []],
    ] as const) {
      const manifest = bxgy(enabled);
      shopify.discounts.clear();
      await port.createDiscount(discountConfig(manifest));
      const { jsonValue } = storedConfig([...shopify.discounts.values()][0]!.metafield);
      expect(jsonValue["tags"]).toEqual(tags);
      expect(jsonValue["collectionIds"]).toEqual(collectionIds);
      const reference = discountConfiguration(manifest);
      expect(jsonValue["tags"]).toEqual(reference.tags);
      expect(jsonValue["collectionIds"]).toEqual(reference.collectionIds);
    }
  });
});

describe("legacy Function metafield migration", () => {
  const profile = { blocks: [bar("ship", 5000), addon(10)] };

  it("rewrites legacy wrapped configs in place, then converges", async () => {
    const { reconcile, shopify } = await setup();
    await reconcile({ tenantId: TENANT_ID, profile, dryRun: false });
    const [discount] = [...shopify.discounts.values()];
    const [transform] = [...shopify.transforms.values()];
    const canonicalDiscount = discount!.metafield;
    const canonicalTransform = transform!.metafield;
    // What the previous release wrote: `{ manifest }` for both, without filter variables.
    discount!.metafield = JSON.stringify({ manifest: JSON.parse(canonicalDiscount!).manifest });
    transform!.metafield = JSON.stringify({ manifest: JSON.parse(canonicalTransform!) });

    shopify.calls.length = 0;
    const migrated = await reconcile({ tenantId: TENANT_ID, profile, dryRun: false });
    expect(migrated).toMatchObject({
      discounts: { created: [], updated: [SHIP], expired: [] },
      cartTransforms: {
        created: [],
        updated: [JSON.parse(canonicalTransform!).digest],
        deleted: [],
      },
    });
    expect(shopify.discounts.size).toBe(1);
    expect(shopify.transforms.size).toBe(1);
    expect(discount!.metafield).toBe(canonicalDiscount);
    expect(transform!.metafield).toBe(canonicalTransform);

    shopify.calls.length = 0;
    const again = await reconcile({ tenantId: TENANT_ID, profile, dryRun: false });
    expect(again).toMatchObject({
      discounts: { created: [], updated: [], expired: [], unchanged: [SHIP] },
      cartTransforms: { created: [], updated: [], deleted: [] },
    });
    expect(shopify.ops().some((op) => /Create|Update|Delete|Metafield/.test(op))).toBe(false);
  });

  it("treats a discount with stale filter variables as drifted", async () => {
    const { reconcile, shopify, port } = await setup();
    await reconcile({ tenantId: TENANT_ID, profile, dryRun: false });
    const [discount] = [...shopify.discounts.values()];
    const canonical = discount!.metafield!;
    const { manifest } = JSON.parse(canonical) as { manifest: { digest: string } };
    for (const stale of [
      { manifest, tags: ["x"], collectionIds: [] },
      { manifest, tags: [], collectionIds: ["gid://shopify/Collection/1"] },
      { manifest, tags: [] },
      { manifest, tags: "x", collectionIds: [] },
    ]) {
      discount!.metafield = JSON.stringify(stale);
      const [listed] = await port.listDiscounts();
      expect(listed).toMatchObject({ id: discount!.id, configDigest: `legacy:${manifest.digest}` });
    }
    discount!.metafield = canonical;
    expect((await port.listDiscounts())[0]!.configDigest).toBe(manifest.digest);
  });

  it("recognizes only Convert cart transform configs", async () => {
    const { port, shopify } = await setup();
    const manifest = compileCartTransformManifest([
      {
        type: "line_update",
        variantId: "gid://shopify/ProductVariant/5",
        pricing: { percentOfEligibleSubtotalBps: 250 },
      },
    ]);
    const seed = (id: string, metafield: string | null) =>
      shopify.transforms.set(id, { id, functionId: "fn", metafield });
    seed("canonical", JSON.stringify(manifest));
    seed("legacy", JSON.stringify({ manifest }));
    seed("tampered", JSON.stringify({ ...manifest, digest: "0".repeat(64) }));
    seed("tampered-legacy", JSON.stringify({ manifest: { ...manifest, digest: "0".repeat(64) } }));
    seed("array", "[]");
    seed("not-json", "{");
    seed("none", null);
    expect(await port.listCartTransforms()).toEqual([
      { id: "canonical", configDigest: manifest.digest },
      { id: "legacy", configDigest: `legacy:${manifest.digest}` },
    ]);
  });
});

describe("H-1: a cart transform deployed before currencies were required", () => {
  /** Signs a manifest the way the previous release did: fixed prices, no currencyCode. */
  const legacyManifest = () => {
    const {
      digest: _ignored,
      currencyCode: _dropped,
      ...body
    } = compileCartTransformManifest({
      rules: [
        {
          type: "lines_merge",
          parentVariantId: "gid://shopify/ProductVariant/100",
          title: "Starter bundle",
          components: [
            { variantId: "gid://shopify/ProductVariant/1", quantity: 1 },
            { variantId: "gid://shopify/ProductVariant/2", quantity: 1 },
          ],
          fixedBundlePriceCents: 1500,
        },
      ],
      currencyCode: "USD",
    });
    return { ...body, digest: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
  };

  it("is still listed as Convert's node, so it can be updated in place", async () => {
    const { port, shopify } = await setup();
    const legacy = legacyManifest();
    shopify.transforms.set("old", {
      id: "old",
      functionId: "fn",
      metafield: JSON.stringify(legacy),
    });
    shopify.transforms.set("old-wrapped", {
      id: "old-wrapped",
      functionId: "fn",
      metafield: JSON.stringify({ manifest: legacy }),
    });
    expect(await port.listCartTransforms()).toEqual([
      { id: "old", configDigest: legacy.digest },
      { id: "old-wrapped", configDigest: `legacy:${legacy.digest}` },
    ]);
  });

  it("is rewritten in place, not duplicated, on the next apply", async () => {
    const { reconcile, shopify } = await setup();
    shopify.transforms.set("old", {
      id: "old",
      functionId: "fn-transform",
      metafield: JSON.stringify(legacyManifest()),
    });
    const result = await reconcile({
      tenantId: TENANT_ID,
      profile: { blocks: [addon(10)] },
      dryRun: false,
    });
    expect(result).toMatchObject({
      cartTransforms: { created: [], updated: [expect.any(String)], deleted: [] },
    });
    expect([...shopify.transforms.keys()]).toEqual(["old"]);
    const rewritten = JSON.parse(shopify.transforms.get("old")!.metafield!) as { digest: string };
    expect(rewritten.digest).not.toBe(legacyManifest().digest);
    expect("cartTransforms" in result && result.cartTransforms.updated).toEqual([rewritten.digest]);
  });
});

describe("createShopifyFunctionsReconciler", () => {
  it("creates, converges, updates, expires and deletes end-to-end, never touching foreign nodes", async () => {
    const { reconcile, shopify } = await setup();
    seedForeignDiscount(shopify, "foreign-discount");
    shopify.transforms.set("foreign-transform", {
      id: "foreign-transform",
      functionId: "x",
      metafield: null,
    });

    const first = await reconcile({
      tenantId: TENANT_ID,
      profile: { blocks: [bar("ship", 5000), bar("old", 3000), addon(10)] },
      dryRun: false,
    });
    expect(first).toMatchObject({
      discounts: { created: [OLD, SHIP], updated: [], expired: [] },
      cartTransforms: { created: [expect.any(String)], deleted: [] },
    });
    expect(shopify.discounts.size).toBe(3);
    expect(shopify.transforms.size).toBe(2);

    shopify.calls.length = 0;
    const again = await reconcile({
      tenantId: TENANT_ID,
      profile: { blocks: [bar("ship", 5000), bar("old", 3000), addon(10)] },
      dryRun: false,
    });
    expect(again).toMatchObject({
      discounts: { created: [], updated: [], expired: [], unchanged: [OLD, SHIP] },
      cartTransforms: { created: [], updated: [], deleted: [] },
    });
    expect(shopify.ops().every((op) => !/Create|Update|Delete|Metafield/.test(op))).toBe(true);

    shopify.calls.length = 0;
    const changed = await reconcile({
      tenantId: TENANT_ID,
      profile: {
        blocks: [bar("ship", 5000, true, "Ships free"), bar("old", 3000, false), addon(25)],
      },
      dryRun: false,
    });
    expect(changed).toMatchObject({
      discounts: { updated: [SHIP], expired: [OLD] },
      cartTransforms: { updated: [expect.any(String)] },
    });
    const writes = shopify.ops().filter((op) => /Create|Update|Delete|Metafield/.test(op));
    // Expire first, then the ship update writes its manifest before reactivating.
    expect(writes).toEqual([
      "ConvertDiscountUpdate",
      "ConvertFunctionMetafield",
      "ConvertDiscountUpdate",
      "ConvertFunctionMetafield",
    ]);

    const removed = await reconcile({
      tenantId: TENANT_ID,
      profile: { blocks: [] },
      dryRun: false,
    });
    expect(removed).toMatchObject({
      discounts: { expired: [SHIP] },
      cartTransforms: { deleted: [expect.any(String)] },
    });
    expect(shopify.discounts.get("foreign-discount")!.status).toBe("ACTIVE");
    expect([...shopify.transforms.keys()]).toEqual(["foreign-transform"]);
    expect(
      [...shopify.discounts.values()].filter((d) => d.status === "ACTIVE").map((d) => d.id),
    ).toEqual(["foreign-discount"]);
  });

  describe("a Convert-managed discount SCHEDULED to start tomorrow", () => {
    async function seededScheduled() {
      const ctx = await setup();
      const manifest = compileDiscountRulesToFunctionManifest(
        [{ type: "free_shipping", key: SHIP, currencyCode: "USD", thresholdCents: 5000 }],
        "shopify_function",
      );
      ctx.shopify.discounts.set("scheduled", {
        id: "scheduled",
        title: "Archway Convert: " + SHIP,
        status: "SCHEDULED",
        startsAt: TOMORROW,
        endsAt: null,
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
        discountClasses: ["SHIPPING"],
        functionId: "fn-convert",
        metafield: JSON.stringify({ manifest }),
      });
      return ctx;
    }

    it("converges to ACTIVE on the first pass and is unchanged on the next", async () => {
      const { reconcile, shopify } = await seededScheduled();
      const first = await reconcile({
        tenantId: TENANT_ID,
        profile: { blocks: [bar("ship", 5000)] },
        dryRun: false,
      });
      expect(first).toMatchObject({
        discounts: { created: [], updated: [SHIP], expired: [] },
      });
      expect(shopify.discounts.get("scheduled")).toMatchObject({
        status: "ACTIVE",
        startsAt: NOW.toISOString(),
        endsAt: null,
      });
      expect(shopify.discounts.size).toBe(1);

      shopify.calls.length = 0;
      const again = await reconcile({
        tenantId: TENANT_ID,
        profile: { blocks: [bar("ship", 5000)] },
        dryRun: false,
      });
      expect(again).toMatchObject({
        discounts: { created: [], updated: [], expired: [], unchanged: [SHIP] },
      });
      expect(shopify.ops().some((op) => /Create|Update|Delete|Metafield/.test(op))).toBe(false);
    });

    it("converges to EXPIRED with startsAt <= endsAt when removed, then is unchanged", async () => {
      const { reconcile, shopify } = await seededScheduled();
      const removed = await reconcile({
        tenantId: TENANT_ID,
        profile: { blocks: [] },
        dryRun: false,
      });
      expect(removed).toMatchObject({ discounts: { expired: [SHIP], updated: [], created: [] } });
      const node = shopify.discounts.get("scheduled")!;
      expect(node.status).toBe("EXPIRED");
      expect(Date.parse(node.startsAt!)).toBeLessThanOrEqual(Date.parse(node.endsAt!));

      shopify.calls.length = 0;
      const again = await reconcile({
        tenantId: TENANT_ID,
        profile: { blocks: [] },
        dryRun: false,
      });
      expect(again).toMatchObject({
        discounts: { created: [], updated: [], expired: [], unchanged: [SHIP] },
      });
      expect(shopify.ops().some((op) => /Create|Update|Delete|Metafield/.test(op))).toBe(false);
    });
  });

  it("plans without writing on a dry run", async () => {
    const { reconcile, shopify } = await setup();
    const summary = await reconcile({
      tenantId: TENANT_ID,
      profile: { blocks: [bar("ship", 5000), addon(10)] },
      dryRun: true,
    });
    expect(summary).toMatchObject({ dryRun: true, discounts: { created: [SHIP] } });
    expect(shopify.ops().toSorted()).toEqual(
      ["ConvertCartTransforms", "ConvertDiscounts", "ConvertGrantedScopes"].toSorted(),
    );
  });

  it("refuses before any write when a scope is missing", async () => {
    const { reconcile, shopify } = await setup({ scopes: ["write_discounts"] });
    await expect(
      reconcile({ tenantId: TENANT_ID, profile: { blocks: [addon(10)] }, dryRun: false }),
    ).rejects.toBeInstanceOf(MissingHostScopesError);
    expect(shopify.ops().some((op) => /Create|Update|Delete|Metafield/.test(op))).toBe(false);
  });

  it("fails closed for an unknown tenant and skips a non-Shopify tenant", async () => {
    const { reconcile } = await setup();
    await expect(
      reconcile({
        tenantId: "00000000-0000-4000-8000-000000000000",
        profile: { blocks: [] },
        dryRun: false,
      }),
    ).rejects.toMatchObject({ reason: "unknown_tenant" });

    const commerce = await shopifyGrant("commerce");
    const calls: string[] = [];
    const skip = createShopifyFunctionsReconciler({
      resolveGrant: async () => commerce.grant,
      custody: commerce.world.custody,
      admin: async (_h, _s, _t, query) => {
        calls.push(query);
        throw new Error("must not call");
      },
    });
    expect(
      await skip({ tenantId: TENANT_ID, profile: { blocks: [bar("x", 1)] }, dryRun: true }),
    ).toEqual({ skipped: "non_shopify_host", dryRun: true });
    expect(calls).toEqual([]);
  });

  it("is the same reconcile the bridge runs, through the real port", async () => {
    const { port } = await setup();
    const summary = await reconcileProfileFunctions({
      profile: { blocks: [bar("ship", 5000)] },
      hostPort: port,
    });
    expect(summary.discounts.created).toEqual([SHIP]);
  });
});
