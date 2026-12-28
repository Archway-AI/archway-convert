import { beforeAll, afterAll, it, expect } from "vitest";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { makeSampleProfile } from "../../config/test/support/fixtures.ts";
import { createConvertMcpServer, type ToolName, type ToolInput } from "../src/index.ts";

let db: TestDb, tenantId: string, server: ReturnType<typeof createConvertMcpServer>;
const profile = makeSampleProfile();

beforeAll(async () => {
  db = await createTestDb();
  const shopId = profile.host.shopId!;
  ({ tenantId } = await provisionTenant(db.pool, {
    tenantKey: "shop:shopify:shopify:" + shopId,
    host: "shopify",
    deployment: "shopify",
    shopId,
  }));
  server = createConvertMcpServer({
    pool: db.pool,
    allowedTenantIds: [tenantId],
    actor: "  draft-agent  ",
  });
  const { planHash } = await server.callTool("convert_config_plan", { tenantId, profile });
  await server.callTool("convert_config_apply", {
    tenantId,
    profile,
    expectedVersion: 0,
    confirm: true,
    planHash,
  });
});
afterAll(async () => {
  await db.drop();
});

function rpc(name: ToolName, args: unknown) {
  return server.dispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}
function audit() {
  return withTenantTransaction(
    db.pool,
    tenantId,
    async (c) =>
      (
        await c.query(
          "select actor from convert.config_audit_log where workspace_id=$1 order by to_version",
          [tenantId],
        )
      ).rows,
  );
}
function current() {
  return server.callTool("convert_config_export", { tenantId });
}

it("drafts PCI-compatible bundle blocks and validates bundle type without applying changes", async () => {
  const before = await current();
  const log = await audit();
  const common = {
    tenantId,
    blockKey: "bundle",
    slot: "primary",
    heading: "Bundle",
    attributeBinding: { mode: "static" },
  } as const;
  const tiers = [{ minQuantity: 2, percentOff: 15 }];
  const cart: ToolInput<"convert_draft_bundle"> = {
    ...common,
    surface: "cart",
    variantIds: ["v"],
    bundleType: "quantity_break",
    quantityBreakTiers: tiers,
  } as const;
  const draft = await server.callTool("convert_draft_bundle", cart);
  expect(draft).toMatchObject({
    tenantId,
    currentVersion: before.version,
    currentDigest: before.digest,
    plan: { valid: true, hasChanges: true },
    bundleManifest: { bundleType: "quantity_break", quantityBreakTiers: tiers },
  });
  expect(draft.draftProfile.blocks.find((b) => b.key === "bundle")).toMatchObject({
    blockType: "smart_cart_cross_sell",
    attributeBinding: { mode: "static" },
    quantityBreakTiers: tiers,
    rulesetKey: "bundle_bundle",
  });
  expect(
    draft.draftProfile.rulesets.find((r) => r.id === "bundle_bundle")?.fallbackAction,
  ).toMatchObject({ variantIds: ["v"] });

  const merge = {
    type: "lines_merge" as const,
    parentVariantId: "parent",
    title: "Set",
    components: [{ variantId: "child", quantity: 2 }],
  };
  // Overwriting a thank_you block with a different surface fails closed with 409
  expect(
    await rpc("convert_draft_bundle", {
      ...common,
      blockKey: "blk_ty_upsell",
      surface: "checkout",
      variantIds: ["parent"],
      bundleType: "lines_merge",
      cartTransformBundle: merge,
    }),
  ).toMatchObject({ error: { data: { status: 409 } } });
  const checkout = await server.callTool("convert_draft_bundle", {
    ...common,
    blockKey: "blk_checkout_bundle",
    surface: "checkout",
    variantIds: ["parent"],
    bundleType: "lines_merge",
    cartTransformBundle: merge,
  });
  expect(checkout.draftProfile.blocks.filter((b) => b.key === "blk_checkout_bundle")).toMatchObject(
    [{ blockType: "upsell_offer", variantIds: ["parent"], cartTransformBundles: [merge] }],
  );
  expect(checkout.plan.changes).toContainEqual(
    expect.objectContaining({ action: "add", key: "blk_checkout_bundle" }),
  );

  const expand = {
    type: "line_expand" as const,
    parentVariantId: "parent",
    components: [{ merchandiseId: "child", quantity: 2, weightBps: 10000 }],
  };
  // Cart Transform never runs on a post-purchase changeset, so a post-purchase step cannot carry a bundle.
  for (const bundle of [
    { bundleType: "line_expand", cartTransformBundle: expand },
    { bundleType: "lines_merge", cartTransformBundle: merge, variantIds: ["parent"] },
  ] as const) {
    expect(
      await rpc("convert_draft_bundle", { ...common, surface: "post_purchase", ...bundle }),
    ).toMatchObject({ error: { data: { status: 400 } } });
  }
  const post = await server.callTool("convert_draft_bundle", {
    ...common,
    surface: "post_purchase",
    variantIds: ["parent"],
    bundleType: "quantity_break",
    quantityBreakTiers: tiers,
  });
  expect(post.draftProfile.blocks.find((b) => b.key === "bundle")).toMatchObject({
    blockType: "post_purchase_funnel",
    steps: [{ heading: "Bundle", variantId: "parent", quantityBreakTiers: tiers }],
  });
  for (const bad of [
    { quantityBreakTiers: undefined },
    { quantityBreakTiers: [] },
    { quantityBreakTiers: [{ minQuantity: 1, percentOff: 10 }] },
    { quantityBreakTiers: [{ minQuantity: 2, percentOff: 0 }] },
    {
      quantityBreakTiers: [
        { minQuantity: 4, percentOff: 15 },
        { minQuantity: 2, percentOff: 10 },
      ],
    },
    { cartTransformBundle: merge },
    { bundleType: "line_expand", quantityBreakTiers: undefined, cartTransformBundle: merge },
    { surface: "thank_you" },
    { heading: "private@example.test" },
    { rulesetKey: "missing", variantIds: undefined },
  ]) {
    expect(await rpc("convert_draft_bundle", { ...cart, ...bad })).toMatchObject({
      error: { data: { status: 400 } },
    });
  }
  // A fixed-price bundle is minor units of one currency, so the draft must name it (H-1).
  const fixedPrice: ToolInput<"convert_draft_bundle"> = {
    ...common,
    blockKey: "blk_fixed_bundle",
    surface: "checkout",
    variantIds: ["parent"],
    bundleType: "lines_merge",
    cartTransformBundle: { ...merge, fixedBundlePriceCents: 1500 },
  };
  expect(await rpc("convert_draft_bundle", fixedPrice)).toHaveProperty("error");
  expect(await rpc("convert_draft_bundle", { ...fixedPrice, currencyCode: "usd" })).toMatchObject({
    error: { data: { status: 400 } },
  });
  const priced = await server.callTool("convert_draft_bundle", {
    ...fixedPrice,
    currencyCode: "USD",
  });
  expect(priced.draftProfile.blocks.find((b) => b.key === "blk_fixed_bundle")).toMatchObject({
    blockType: "upsell_offer",
    currencyCode: "USD",
    cartTransformBundles: [{ fixedBundlePriceCents: 1500 }],
  });
  expect(await current()).toEqual(before);
  expect(await audit()).toEqual(log);
});

it("sizes draft experiments from active arm weights with optional overrides and no writes", async () => {
  const before = await current(),
    log = await audit();
  const sampleSize = { baselineRate: 0.1, mdeRelative: 0.2, dailyTraffic: 1000 };
  const args = {
    tenantId,
    experimentKey: "bundle_test",
    name: "Bundle test",
    surface: "cart",
    slot: "primary",
    sampleSize,
    guardrails: { minExposuresPerArm: 150 },
  } as const;
  const draft = await server.callTool("convert_draft_experiment", args);
  expect(draft).toMatchObject({
    tenantId,
    currentVersion: before.version,
    currentDigest: before.digest,
    experiment: {
      status: "draft",
      variants: [
        { variantKey: "control", weight: 50, isHoldout: true },
        { variantKey: "treatment", weight: 50, isHoldout: false },
      ],
      guardrails: args.guardrails,
    },
    sampleSize: { totalExposures: 7682, estimatedDays: 8 },
    plan: { valid: true, hasChanges: true },
  });
  expect(draft.draftProfile.experiments).toContainEqual(draft.experiment);
  const variants = [
    { variantKey: "treatment", weight: 80 },
    { variantKey: "control", weight: 20, isHoldout: true },
  ];
  const weighted = await server.callTool("convert_draft_experiment", { ...args, variants });
  expect(weighted.sampleSize).toEqual(
    await server.callTool("convert_sample_size", {
      tenantId,
      ...sampleSize,
      controlWeight: 20,
      treatmentWeight: 80,
    }),
  );
  const override = await server.callTool("convert_draft_experiment", {
    ...args,
    variants,
    sampleSize: { ...sampleSize, controlWeight: 50, treatmentWeight: 50 },
  });
  expect(override.sampleSize).toEqual(draft.sampleSize);
  // Multi-arm (3-arm 20/40/40) scales totalExposures & estimatedDays across all arms
  const threeArm = await server.callTool("convert_draft_experiment", {
    ...args,
    variants: [
      { variantKey: "control", weight: 20, isHoldout: true },
      { variantKey: "treat_a", weight: 40 },
      { variantKey: "treat_b", weight: 40 },
    ],
  });
  expect(threeArm.sampleSize.totalExposures).toBeGreaterThan(
    threeArm.sampleSize.controlExposures + threeArm.sampleSize.treatmentExposures,
  );
  expect(threeArm.sampleSize.estimatedDays).toBe(
    Math.ceil(threeArm.sampleSize.totalExposures / sampleSize.dailyTraffic),
  );
  for (const bad of [
    { sampleSize: { ...sampleSize, mdeAbsolute: 0.1 } },
    { sampleSize: { ...sampleSize, controlWeight: 0.5 } },
    { variants: [{ variantKey: "one", weight: 100 }] },
    { name: "private@example.test" },
    { status: "running" },
  ]) {
    expect(await rpc("convert_draft_experiment", { ...args, ...bad })).toMatchObject({
      error: { data: { status: 400 } },
    });
  }
  expect(await current()).toEqual(before);
  expect(await audit()).toEqual(log);
});

it("requires a current revision, evaluates 30-day guardrails and SRM, then promotes and audits exactly once", async () => {
  const before = await current(),
    log = await audit();
  const experimentKey = "exp_ty_monetize";
  const promote = {
    tenantId,
    experimentKey,
    winnerVariantKey: "upsell_v1",
    expectedVersion: before.version,
  };
  for (const [invalid, status] of [
    [{ expectedVersion: undefined }, 400],
    [{ force: true }, 400],
    [{ actor: "someone" }, 400],
    [{ winnerVariantKey: "control" }, 400],
    [{ experimentKey: "unknown" }, 404],
    [{ expectedVersion: before.version + 1 }, 409],
    [{ expectedDigest: "0".repeat(64) }, 409],
  ] as const) {
    expect(await rpc("convert_promote_winner", { ...promote, ...invalid })).toMatchObject({
      error: { data: { status } },
    });
  }
  async function seed(
    variant: string,
    count: number,
    conversions: number,
    batch: string,
    days = 1,
  ) {
    await withTenantTransaction(db.pool, tenantId, async (c) => {
      await c.query(
        `insert into convert.experiment_exposures
        (workspace_id,experiment_key,variant_key,is_holdout,subject_token_hash,slot,converted_at,exposed_at)
        select $1,$2,$3,$3='control',$4||i,'primary',case when i<=$5 then now() end,now()-make_interval(days=>$6)
        from generate_series(1,$7::int) i`,
        [tenantId, experimentKey, variant, batch, conversions, days, count],
      );
    });
  }
  await seed("control", 200, 20, "old", 31);
  expect(await rpc("convert_promote_winner", promote)).toMatchObject({
    error: {
      code: -32009,
      data: {
        status: 409,
        error: "guardrails_not_met",
        srmWarning: false,
        bayesianWinProbability: 0.5,
        guardrailReasons: expect.arrayContaining([
          "insufficient_control_exposures",
          "insufficient_treatment_conversions",
          "below_min_win_probability",
          "missing_exposures",
        ]),
      },
    },
  });
  await seed("control", 200, 20, "a");
  await seed("upsell_v1", 200, 140, "b");
  expect(await rpc("convert_promote_winner", promote)).toMatchObject({
    error: {
      code: -32009,
      data: {
        status: 409,
        error: "guardrails_not_met",
        srmWarning: true,
        srmPValue: expect.any(Number),
        guardrailReasons: ["srm_detected"],
      },
    },
  });
  expect(await current()).toEqual(before);
  expect(await audit()).toEqual(log);
  await seed("upsell_v1", 600, 420, "c");
  const contenders = await Promise.allSettled([
    server.callTool("convert_promote_winner", promote),
    server.callTool("convert_promote_winner", promote),
  ]);
  expect(contenders).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        status: "fulfilled",
        value: expect.objectContaining({ promoted: true, noOp: false }),
      }),
      expect.objectContaining({
        status: "rejected",
        reason: expect.objectContaining({ status: 409 }),
      }),
    ]),
  );
  const after = await current();
  expect(after.version).toBe(before.version + 1);
  expect(after.digest).not.toBe(before.digest);
  expect(after.profile.experiments).toMatchObject([
    { status: "concluded", winnerVariantKey: "upsell_v1" },
  ]);
  expect(
    await server.callTool("convert_promote_winner", {
      tenantId,
      experimentKey,
      winnerVariantKey: "upsell_v1",
      expectedDigest: after.digest,
    }),
  ).toMatchObject({ promoted: false, noOp: true });
  expect(await current()).toEqual(after);
  expect(await audit()).toEqual([...log, { actor: "draft-agent" }]);
});
