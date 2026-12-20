import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, resolveActiveShopifyTenant } from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { ConfigValidationError, applyProfile, planProfile } from "../src/service.ts";
import { parseConvertProfile, type ConvertProfile } from "../src/schema.ts";
import { applyConfigV1, diffConfigV1, exportConfigV1 } from "../src/service-v1.ts";
import { diffConvertConfigV1, toConvertConfigV1 } from "../src/envelope-v1.ts";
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
