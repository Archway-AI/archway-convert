import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, resolveActiveShopifyTenant } from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { ConfigValidationError, applyProfile, planProfile } from "../src/service.ts";
import { parseConvertProfile, type ConvertProfile } from "../src/schema.ts";
import { applyConfigV1, diffConfigV1, exportConfigV1 } from "../src/service-v1.ts";
import {
  diffConvertConfigV1,
  toConvertConfigV1,
  validateConvertConfigV1,
} from "../src/envelope-v1.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

const actor = "security-wave-s1";
const shop = () => `s1-${randomUUID().slice(0, 8)}.myshopify.com`;

function withHost(host: Partial<ConvertProfile["host"]>, base = makeSampleProfile()) {
  return { ...base, host: { ...base.host, ...host } } as ConvertProfile;
}

describe("C-2: host.shopDomain is a strict public hostname", () => {
  it.each([
    "https://evil.myshopify.com",
    "evil.myshopify.com/admin",
    "evil.myshopify.com:443",
    "user@evil.myshopify.com",
    " evil.myshopify.com",
    "evil.myshopify.com\n",
    "EVIL.myshopify.com",
    "127.0.0.1",
    "[::1]",
    "localhost",
    "shop.localhost",
    "printer.local",
    "metadata.internal",
    "nodot",
    "-bad.myshopify.com",
    "bad-.myshopify.com",
    "a..myshopify.com",
    `${"a".repeat(64)}.myshopify.com`,
    `${"a.".repeat(127)}com`,
  ])("rejects %j", (shopDomain) => {
    expect(parseConvertProfile(withHost({ shopDomain })).ok).toBe(false);
  });

  it("requires a *.myshopify.com domain for the Shopify adapter", () => {
    expect(parseConvertProfile(withHost({ shopDomain: "shop.example.com" })).ok).toBe(false);
    expect(parseConvertProfile(withHost({ shopDomain: "demo-1.myshopify.com" })).ok).toBe(true);
  });

  it("accepts a public storefront hostname for the Commerce adapter", () => {
    const parsed = parseConvertProfile(
      withHost({
        adapter: "commerce",
        deployment: "pilot",
        shopDomain: "site.store.test",
      }),
    );
    expect(parsed.ok, parsed.ok ? "" : parsed.errors.join("\n")).toBe(true);
  });
});

describe("C-2: bound host identity is immutable through Config-as-Code (PG18)", () => {
  let db: TestDb;
  let seq = 0;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  async function boundTenant() {
    seq += 1;
    const shopId = `77${seq}${Date.now() % 100000}`;
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
    const profile = withHost({ shopId, shopDomain: shop() });
    await applyProfile(db.pool, tenantId, profile, { actor, force: true });
    return { tenantId, profile };
  }

  const MUTATIONS: ReadonlyArray<[string, Partial<Record<string, unknown>>]> = [
    ["host.shopDomain", { shopDomain: "other-shop.myshopify.com" }],
    ["host.shopDomain", { shopDomain: undefined }],
    ["host.secretSlotRef", { secretSlotRef: "doppler:attacker/prod:SHOPIFY_TOKEN" }],
    ["host.secretSlotRef", { secretSlotRef: undefined }],
    ["host.webhookSecretSlotRef", { webhookSecretSlotRef: "doppler:attacker/prod:HMAC" }],
    ["host.webhookSecretSlotRef", { webhookSecretSlotRef: undefined }],
  ];

  it.each(MUTATIONS)(
    "refuses to change or clear %s in plan, apply and v1 diff/apply",
    async (field, patch) => {
      const { tenantId, profile } = await boundTenant();
      const desired = withHost(patch as Partial<ConvertProfile["host"]>, profile);
      for (const key of Object.keys(patch)) {
        if (patch[key] === undefined) delete (desired.host as Record<string, unknown>)[key];
      }
      const message = expect.stringContaining(field);

      const plan = await planProfile(db.pool, tenantId, desired);
      expect(plan.plan.valid).toBe(false);
      expect(plan.plan.validationErrors).toContainEqual(message);

      for (const dryRun of [true, false]) {
        await expect(
          applyProfile(db.pool, tenantId, desired, { actor, dryRun, force: true }),
        ).rejects.toBeInstanceOf(ConfigValidationError);
      }

      const before = await exportConfigV1(db.pool, tenantId);
      const document = toConvertConfigV1(desired);
      await expect(
        diffConfigV1(db.pool, tenantId, document, { prune: true }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { errors: expect.arrayContaining([message]) },
      });
      await expect(
        applyConfigV1(db.pool, tenantId, document, {
          actor,
          dryRun: false,
          prune: true,
          expectedRevision: before.revision,
          planHash: diffConvertConfigV1(before.config, document, { prune: true }).plan_hash,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect((await exportConfigV1(db.pool, tenantId)).revision).toBe(before.revision);
    },
  );

  it("allows restating the bound values, with the shop domain compared case-insensitively", async () => {
    const { tenantId, profile } = await boundTenant();
    const same = await applyProfile(db.pool, tenantId, profile, { actor, force: true });
    expect(same.noOp).toBe(true);
    const plan = await planProfile(db.pool, tenantId, withHost({ apiVersion: "2027-01" }, profile));
    expect(plan.plan.valid).toBe(true);
  });

  it("binds shopDomain and secret refs on first apply and stamps them onto the rollback snapshot", async () => {
    seq += 1;
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:s1-unbound-${seq}`,
      host: "shopify",
      deployment: "shopify",
    });
    const domain = shop();
    const { shopId: _unbound, ...host } = makeSampleProfile().host;
    const desired = toConvertConfigV1({
      ...makeSampleProfile(),
      host: { ...host, shopDomain: domain },
    });
    const empty = await exportConfigV1(db.pool, tenantId);
    const plan = await diffConfigV1(db.pool, tenantId, desired, { prune: true });
    const receipt = await applyConfigV1(db.pool, tenantId, desired, {
      actor,
      dryRun: false,
      prune: true,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
    });
    expect(receipt.applied).toBe(true);
    const snapshotHost = receipt.rollback_snapshot.resources.host;
    expect(snapshotHost).toMatchObject({
      shopDomain: domain,
      secret_slot_ref: { $secretRef: host.secretSlotRef },
      webhook_secret_slot_ref: { $secretRef: host.webhookSecretSlotRef },
    });
    expect(receipt.rollback_snapshot.resources.blocks).toEqual(empty.config.resources.blocks);

    const rollbackPlan = await diffConfigV1(db.pool, tenantId, receipt.rollback_snapshot, {
      prune: true,
    });
    const rolledBack = await applyConfigV1(db.pool, tenantId, receipt.rollback_snapshot, {
      actor,
      dryRun: false,
      prune: true,
      expectedRevision: rollbackPlan.base_revision,
      planHash: rollbackPlan.plan_hash,
    });
    expect(rolledBack.applied).toBe(true);
    expect((await exportConfigV1(db.pool, tenantId)).config.resources.host.shopDomain).toBe(domain);
  });

  it("maps a concurrent claim that slips past the pre-check (23505) to the same validation error", async () => {
    const domain = shop();
    const claimant = async () => {
      seq += 1;
      const shopId = `99${seq}${Date.now() % 100000}`;
      const { tenantId } = await provisionTenant(db.pool, {
        tenantKey: `shop:shopify:shopify:${shopId}`,
        host: "shopify",
        deployment: "shopify",
        shopId,
      });
      return { tenantId, profile: withHost({ shopId, shopDomain: domain }) };
    };
    const first = await claimant();
    const second = await claimant();

    // Hold the first claim uncommitted, so the second passes the resolver pre-check and then waits on the index.
    let entered!: () => void;
    let release!: () => void;
    const inFirst = new Promise<void>((resolve) => (entered = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    const firstApply = applyProfile(db.pool, first.tenantId, first.profile, {
      actor,
      force: true,
      beforeCommit: async () => {
        entered();
        await held;
      },
    });
    await inFirst;
    const secondApply = applyProfile(db.pool, second.tenantId, second.profile, {
      actor,
      force: true,
    });
    const secondSettled = secondApply.then(
      () => undefined,
      () => undefined,
    );
    try {
      for (let waiting = 0; waiting === 0;) {
        const res = await db.pool.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`,
        );
        waiting = res.rows[0]!.n;
        if (waiting === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release();
    }

    await expect(firstApply).resolves.toMatchObject({ applied: true });
    await expect(secondApply).rejects.toMatchObject({
      errors: ["host.shopDomain is already bound to another active Shopify tenant"],
    });
    await expect(secondApply).rejects.toBeInstanceOf(ConfigValidationError);
    await secondSettled;
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBe(first.tenantId);
  });

  it("applies over a legacy pre-image and returns a rollback snapshot that validates and re-applies", async () => {
    const { tenantId, profile } = await boundTenant();
    const domain = profile.host.shopDomain!;
    const fixedPrice = {
      type: "lines_merge",
      parentVariantId: "gid://shopify/ProductVariant/100",
      title: "Set",
      components: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 2 }],
      fixedBundlePriceCents: 1500,
    } as const;
    const withBundle = {
      ...profile,
      blocks: [
        ...profile.blocks,
        {
          key: "blk_bundle",
          surface: "cart",
          slot: "cart_items",
          displayOrder: 5,
          enabled: true,
          blockType: "smart_cart_addon",
          heading: "Make it a set",
          variantId: "gid://shopify/ProductVariant/9",
          defaultEnabled: false,
          customAttributes: [],
          currencyCode: "USD",
          cartTransformBundles: [fixedPrice],
        },
        {
          key: "blk_pp",
          surface: "post_purchase",
          slot: "post_purchase_primary",
          displayOrder: 1,
          enabled: true,
          blockType: "post_purchase_funnel",
          steps: [
            { stepKey: "pp_one", heading: "One more", variantId: "gid://shopify/ProductVariant/7" },
          ],
        },
      ],
    } as ConvertProfile;
    await applyProfile(db.pool, tenantId, withBundle, { actor, force: true });

    // Rows written before H-1 and C-2: a monetary bundle with no currency, a post-purchase step bundle no Cart
    // Transform ever ran, and a padded mixed-case shop domain.
    await db.pool.query(
      `update convert.blocks set config_json = config_json - 'currencyCode'
       where workspace_id = $1 and key = 'blk_bundle'`,
      [tenantId],
    );
    await db.pool.query(
      `update convert.blocks
         set config_json = jsonb_set(jsonb_set(config_json, '{steps,0,cartTransformBundles}', $2::jsonb),
                                     '{steps,0,currencyCode}', '"USD"')
       where workspace_id = $1 and key = 'blk_pp'`,
      [tenantId, JSON.stringify([fixedPrice])],
    );
    const legacyDomain = `  ${domain.toUpperCase().replace(".MYSHOPIFY.COM", ".MyShopify.com")}  `;
    await db.pool.query(
      "update convert.host_connections set shop_domain = $2 where workspace_id = $1",
      [tenantId, legacyDomain],
    );

    const desired = toConvertConfigV1({
      ...withBundle,
      blocks: withBundle.blocks.map((block) =>
        block.key === "blk_bundle" ? { ...block, heading: "Complete the set" } : block,
      ),
    });
    const plan = await diffConfigV1(db.pool, tenantId, desired, { prune: true });
    const receipt = await applyConfigV1(db.pool, tenantId, desired, {
      actor,
      dryRun: false,
      prune: true,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
    });
    expect(receipt.applied).toBe(true);

    const snapshot = receipt.rollback_snapshot;
    const validation = validateConvertConfigV1(snapshot);
    expect(validation.valid, JSON.stringify(validation.valid ? [] : validation.errors)).toBe(true);
    expect(snapshot.resources.host.shopDomain).toBe(domain);
    expect(snapshot.resources.blocks.find((b) => b.key === "blk_bundle")).toMatchObject({
      heading: "Make it a set",
      currencyCode: "USD",
      cartTransformBundles: [fixedPrice],
    });
    const legacyStep = snapshot.resources.blocks.find((b) => b.key === "blk_pp");
    expect(legacyStep).toMatchObject({ steps: [{ stepKey: "pp_one" }] });
    expect(legacyStep).not.toHaveProperty("steps.0.cartTransformBundles");
    expect(legacyStep).not.toHaveProperty("steps.0.currencyCode");

    const rollbackPlan = await diffConfigV1(db.pool, tenantId, snapshot, { prune: true });
    const rolledBack = await applyConfigV1(db.pool, tenantId, snapshot, {
      actor,
      dryRun: false,
      prune: true,
      expectedRevision: rollbackPlan.base_revision,
      planHash: rollbackPlan.plan_hash,
    });
    expect(rolledBack.applied).toBe(true);
    const restored = await exportConfigV1(db.pool, tenantId);
    expect(restored.config.resources.host.shopDomain).toBe(domain);
    expect(restored.config.resources.blocks.find((b) => b.key === "blk_bundle")).toMatchObject({
      heading: "Make it a set",
      currencyCode: "USD",
    });
  });

  /** A bound tenant whose only monetary bundle block was stored before H-1, without a currency. */
  async function legacyBundleTenant(keepProgressBar: boolean) {
    const { tenantId, profile } = await boundTenant();
    const base = {
      ...profile,
      blocks: profile.blocks.filter(
        (block) => keepProgressBar || block.blockType !== "smart_cart_progress_bar",
      ),
    } as ConvertProfile;
    const withBundle = {
      ...base,
      blocks: [
        ...base.blocks,
        {
          key: "blk_bundle",
          surface: "cart",
          slot: "cart_items",
          displayOrder: 5,
          enabled: true,
          blockType: "smart_cart_addon",
          heading: "Make it a set",
          variantId: "gid://shopify/ProductVariant/9",
          defaultEnabled: false,
          customAttributes: [],
          currencyCode: "USD",
          cartTransformBundles: [
            {
              type: "lines_merge",
              parentVariantId: "gid://shopify/ProductVariant/100",
              title: "Set",
              components: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 2 }],
              fixedBundlePriceCents: 1500,
            },
          ],
        },
      ],
    } as ConvertProfile;
    await applyProfile(db.pool, tenantId, withBundle, { actor, force: true });
    await db.pool.query(
      `update convert.blocks set config_json = config_json - 'currencyCode'
       where workspace_id = $1 and key = 'blk_bundle'`,
      [tenantId],
    );
    return { tenantId, desired: toConvertConfigV1(base) };
  }

  const receiptCount = async (tenantId: string) =>
    Number(
      (
        await db.pool.query<{ n: string }>(
          "select count(*) as n from convert.config_apply_receipts where workspace_id = $1",
          [tenantId],
        )
      ).rows[0]!.n,
    );

  it("refuses to prune the last legacy monetary bundle when no currency can make the rollback snapshot valid", async () => {
    const { tenantId, desired } = await legacyBundleTenant(false);
    const before = await exportConfigV1(db.pool, tenantId);
    const plan = await diffConfigV1(db.pool, tenantId, desired, { prune: true });
    expect(plan.base_revision).toBe(before.revision);

    for (const dryRun of [true, false]) {
      await expect(
        applyConfigV1(db.pool, tenantId, desired, {
          actor,
          dryRun,
          prune: true,
          expectedRevision: plan.base_revision,
          planHash: plan.plan_hash,
          idempotencyKey: `prune-legacy-${dryRun}`,
          beforeCommit: () => {
            throw new Error("beforeCommit must not run for an unusable rollback snapshot");
          },
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: {
          errors: expect.arrayContaining([expect.stringContaining("rollback snapshot")]),
        },
      });
    }

    const after = await exportConfigV1(db.pool, tenantId);
    expect(after.revision).toBe(before.revision);
    expect(after.version).toBe(before.version);
    expect(after.config.resources.blocks.find((b) => b.key === "blk_bundle")).toBeDefined();
    expect(await receiptCount(tenantId)).toBe(0);
  });

  it("prunes the last legacy monetary bundle with a rollback snapshot stamped from the one progress bar currency", async () => {
    const { tenantId, desired } = await legacyBundleTenant(true);
    const plan = await diffConfigV1(db.pool, tenantId, desired, { prune: true });
    const receipt = await applyConfigV1(db.pool, tenantId, desired, {
      actor,
      dryRun: false,
      prune: true,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "prune-legacy-with-bar",
    });
    expect(receipt.applied).toBe(true);
    expect(await receiptCount(tenantId)).toBe(1);

    const snapshot = receipt.rollback_snapshot;
    const validation = validateConvertConfigV1(snapshot);
    expect(validation.valid, JSON.stringify(validation.valid ? [] : validation.errors)).toBe(true);
    expect(snapshot.resources.blocks.find((b) => b.key === "blk_bundle")).toMatchObject({
      currencyCode: "USD",
    });

    const rollbackPlan = await diffConfigV1(db.pool, tenantId, snapshot, { prune: true });
    const rolledBack = await applyConfigV1(db.pool, tenantId, snapshot, {
      actor,
      dryRun: false,
      prune: true,
      expectedRevision: rollbackPlan.base_revision,
      planHash: rollbackPlan.plan_hash,
    });
    expect(rolledBack.applied).toBe(true);
    const restored = await exportConfigV1(db.pool, tenantId);
    expect(restored.config.resources.blocks.find((b) => b.key === "blk_bundle")).toMatchObject({
      heading: "Make it a set",
      currencyCode: "USD",
    });
  });

  it("refuses a second active Shopify tenant claiming a bound shop domain with a validation error", async () => {
    const victim = await boundTenant();
    const domain = victim.profile.host.shopDomain!;
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBe(victim.tenantId);

    seq += 1;
    const shopId = `88${seq}${Date.now() % 100000}`;
    const { tenantId: attacker } = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
    const error = ["host.shopDomain is already bound to another active Shopify tenant"];
    for (const claim of [domain, domain.replace("s1-", "S1-")]) {
      const desired = withHost({ shopId, shopDomain: claim.toLowerCase() });
      for (const dryRun of [true, false]) {
        await expect(
          applyProfile(db.pool, attacker, desired, { actor, dryRun, force: true }),
        ).rejects.toMatchObject({ errors: error });
      }
      const document = toConvertConfigV1(desired);
      const base = await exportConfigV1(db.pool, attacker);
      // A typed validation failure (the API's 400), never an unhandled 23505 (500).
      const refused = { code: "VALIDATION_FAILED", status: 400, details: { errors: error } };
      await expect(
        diffConfigV1(db.pool, attacker, document, { prune: true }),
      ).rejects.toMatchObject(refused);
      await expect(
        applyConfigV1(db.pool, attacker, document, {
          actor,
          dryRun: false,
          prune: true,
          expectedRevision: base.revision,
          planHash: diffConvertConfigV1(base.config, document, { prune: true }).plan_hash,
        }),
      ).rejects.toMatchObject(refused);
    }
    expect(await resolveActiveShopifyTenant(db.pool, domain)).toBe(victim.tenantId);
  });
});
