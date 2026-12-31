import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CONVERT_APP_ROLE,
  isPgError,
  provisionTenant,
  withTenantTransaction,
} from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  ARCHWAY_EXTENSION_HOST,
  ARCHWAY_EXTENSION_SCHEMA_ID,
  applyAppExtension,
  ExtensionError,
  inspectAppExtension,
  listInstalledExtensions,
  parseExtensionFragments,
  uninstallAppExtension,
  type ApplyExtensionInput,
  type InspectExtensionInput,
} from "../src/extensions.ts";
import { applyProfile, exportProfile } from "../src/service.ts";
import { DEFAULT_BRAND_KIT } from "../src/schema.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const PIN_1 = "1".repeat(40);
const PIN_2 = "2".repeat(40);

function makeAppRuleset(id = "rs_ext_upsell", variantId = "var_ext_1") {
  return {
    id,
    name: "Extension Upsell Ruleset",
    version: 1,
    enabled: true,
    maxResults: 2,
    rules: [
      {
        id: "r_ext_1",
        priority: 10,
        match: "all" as const,
        conditions: [{ type: "cart_subtotal" as const, minCents: 1500 }],
        action: {
          type: "static_variants" as const,
          variantIds: [variantId],
          excludeInCart: true,
        },
      },
    ],
  };
}

function makeAppBlock(
  key = "blk_ext_upsell",
  rulesetKey = "rs_ext_upsell",
  heading = "Recommended add-on",
) {
  return {
    key,
    surface: "thank_you" as const,
    slot: "thank_you_after_details",
    blockType: "upsell_offer" as const,
    displayOrder: 5,
    enabled: true,
    rulesetKey,
    heading,
    maxItems: 2,
    ctaLabel: "Add now",
  };
}

function makeAppPromo(key = "promo_ext_bar", message = "Free bonus gift over $75") {
  return {
    key,
    kind: "promo_bar" as const,
    enabled: true,
    messages: [message],
  };
}

function makeAppSurvey(key = "srv_ext_nps") {
  return {
    key,
    slot: "thank_you_after_details" as const,
    prompt: "How likely are you to recommend our bundle?",
    questionType: "nps" as const,
    options: [],
    randomizeOptions: false,
    allowOther: false,
    skipReturningCustomers: true,
    metafieldNamespace: "archway_convert",
    metafieldKey: "ext_nps_score",
    enabled: true,
  };
}

function makeAppLandingPage(
  key = "lp_ext_bundle",
  slug = "bundle-builder",
  rulesetKey = "rs_ext_upsell",
) {
  return {
    key,
    slug,
    title: "Bundle Builder",
    cmsDocumentRef: "cms://documents/bundle-builder",
    rulesetKey,
    offerBindings: [{ slotKey: "hero_primary", variantId: "var_ext_1" }],
    targeting: { countries: ["US"] },
    enabled: true,
  };
}

describe("parseExtensionFragments unit validation", () => {
  it("merges direct, content.resources, content.config, JSON string, and snake/camel aliases", () => {
    const parsed = parseExtensionFragments([
      {
        path: "convert/rulesets.json",
        content: { rulesets: [makeAppRuleset("rs_a")] },
      },
      {
        path: "convert/resources.json",
        content: {
          schema: "archway.convert.config.v1",
          schema_version: "1",
          resources: {
            blocks: [makeAppBlock("blk_a", "rs_a")],
            promo_placements: [
              {
                key: "promo_overlay_v1",
                kind: "promo_overlay",
                heading: "Join VIP",
                ctaLabel: "Join",
                triggers: [{ type: "dwell_seconds", minSeconds: 3 }],
                leadCapture: {
                  channels: ["email"],
                  consentRequired: true,
                  consentText: "I agree to receive updates.",
                  submitLabel: "Subscribe",
                  campaigns_webhook_secret_ref: {
                    $secretRef: "doppler:convert/dev:EXT_CAMPAIGNS_WEBHOOK",
                  },
                },
              },
            ],
            survey_questions: [makeAppSurvey("srv_a")],
            landing_pages: [makeAppLandingPage("lp_a", "ext-a", "rs_a")],
          },
        },
      },
      {
        path: "convert/config-wrapped.json",
        content: JSON.stringify({
          config: {
            promoPlacements: [makeAppPromo("promo_b")],
            surveyQuestions: [makeAppSurvey("srv_b")],
            landingPages: [makeAppLandingPage("lp_b", "ext-b", "rs_a")],
          },
        }),
      },
    ]);

    expect(parsed.rulesets.map((r) => r.id)).toEqual(["rs_a"]);
    expect(parsed.blocks.map((b) => b.key)).toEqual(["blk_a"]);
    expect(parsed.promoPlacements.map((p) => p.key)).toEqual(["promo_b", "promo_overlay_v1"]);
    const overlay = parsed.promoPlacements.find((p) => p.key === "promo_overlay_v1");
    expect(
      overlay?.kind === "promo_overlay" ? overlay.leadCapture?.campaignsWebhookSlotRef : null,
    ).toBe("doppler:convert/dev:EXT_CAMPAIGNS_WEBHOOK");
    expect(parsed.surveyQuestions.map((s) => s.key)).toEqual(["srv_a", "srv_b"]);
    expect(parsed.landingPages.map((lp) => lp.key)).toEqual(["lp_a", "lp_b"]);
  });

  it("rejects invalid fragment payloads, host overrides, PCI violations, secrets, and duplicates with 422", () => {
    const cases: Array<[string, Parameters<typeof parseExtensionFragments>[0], RegExp]> = [
      [
        "non-object content",
        [{ path: "bad.json", content: ["not", "an", "object"] }],
        /JSON object/i,
      ],
      ["malformed JSON string", [{ path: "bad.json", content: "{not json" }], /not valid JSON/i],
      [
        "forbidden host mutation",
        [{ path: "host.json", content: { host: { adapter: "shopify" } } }],
        /unsupported resource key "host"/i,
      ],
      [
        "unknown resource key",
        [{ path: "unknown.json", content: { bogusKey: [] } }],
        /unsupported resource key "bogusKey"/i,
      ],
      [
        "PCI surface violation (cart block on checkout)",
        [
          {
            path: "pci.json",
            content: {
              blocks: [
                {
                  key: "blk_illegal",
                  surface: "checkout",
                  slot: "checkout_after_items",
                  blockType: "smart_cart_cross_sell",
                  displayOrder: 1,
                  enabled: true,
                  rulesetKey: "rs_a",
                  heading: "Bad",
                  maxItems: 1,
                  ctaLabel: "Add",
                },
              ],
            },
          },
        ],
        /only permits declarative CHECKOUTBLOCKS1/i,
      ],
      [
        "plaintext secret in fragment",
        [
          {
            path: "secret.json",
            content: {
              promo_placements: [
                makeAppPromo("promo_leak", "Use token shpat_abcdefghijklmnopqrstuvwxyz012345"),
              ],
            },
          },
        ],
        /plaintext secret/i,
      ],
      [
        "duplicate block key across fragments",
        [
          { path: "a.json", content: { blocks: [makeAppBlock("blk_dup", "rs_a")] } },
          { path: "b.json", content: { blocks: [makeAppBlock("blk_dup", "rs_a")] } },
        ],
        /duplicate block key "blk_dup"/i,
      ],
      [
        "prototype pollution key",
        [{ path: "proto.json", content: JSON.parse('{"__proto__": {"polluted": true}}') }],
        /forbidden key "__proto__"/i,
      ],
    ];

    for (const [label, fragments, pattern] of cases) {
      let caught: unknown;
      try {
        parseExtensionFragments(fragments);
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toBeInstanceOf(ExtensionError);
      const extErr = caught as ExtensionError;
      expect(extErr.code, label).toBe("INVALID_FRAGMENT");
      expect(extErr.status, label).toBe(422);
      const messages = ((extErr.details["errors"] as readonly string[] | undefined) ?? []).join(
        "\n",
      );
      expect(messages, label).toMatch(pattern);
    }
  });

  it("does not fail read-time parsing of stored fragments whose landing page has a legacy low-contrast brandKit", () => {
    const legacyLowContrastKit = {
      ...DEFAULT_BRAND_KIT,
      mode: "custom" as const,
      colors: { ...DEFAULT_BRAND_KIT.colors, accent: "#fde68a", accentFg: "#ffffff" },
    };
    const parsed = parseExtensionFragments([
      {
        path: "convert/legacy-pages.json",
        content: {
          landing_pages: [
            {
              ...makeAppLandingPage("lp_legacy_contrast", "legacy-contrast", "rs_a"),
              brandKit: legacyLowContrastKit,
            },
          ],
        },
      },
    ]);
    expect(parsed.landingPages).toHaveLength(1);
    expect(parsed.landingPages[0]?.brandKit).toEqual(legacyLowContrastKit);
  });
});

describe("Convert app extensions service on PostgreSQL 18 with FORCE RLS", () => {
  let db: TestDb;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb();
    const a = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:5551001",
      host: "shopify",
      deployment: "shopify",
      shopId: "5551001",
      displayName: "Extension Tenant A",
    });
    const b = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:5551002",
      host: "shopify",
      deployment: "shopify",
      shopId: "5551002",
      displayName: "Extension Tenant B",
    });
    tenantA = a.tenantId;
    tenantB = b.tenantId;

    // Seed merchant-owned configuration on Tenant A.
    const merchantProfile = makeSampleProfile();
    merchantProfile.host.shopId = "5551001";
    merchantProfile.host.shopDomain = "ext-tenant-a.myshopify.com";
    merchantProfile.promoPlacements = [
      {
        key: "merchant_free_ship",
        kind: "promo_bar",
        enabled: true,
        messages: ["Merchant free shipping over $50"],
      },
    ];
    await applyProfile(db.pool, tenantA, merchantProfile, {
      expectedVersion: 0,
      actor: "merchant-admin",
    });
  });

  afterAll(async () => {
    await db.drop();
  });

  it("lists empty extensions on a fresh tenant and throws 404 for unknown tenants", async () => {
    const empty = await listInstalledExtensions(db.pool, tenantA);
    expect(empty).toEqual({
      ok: true,
      schema: ARCHWAY_EXTENSION_SCHEMA_ID,
      host: ARCHWAY_EXTENSION_HOST,
      tenantId: tenantA,
      extensions: [],
    });

    await expect(
      listInstalledExtensions(db.pool, "0195f6a8-3c1e-7d2a-9b4f-0000000000ff"),
    ).rejects.toMatchObject({
      name: "ExtensionError",
      code: "TENANT_NOT_FOUND",
      status: 404,
    });
  });

  it("inspects cleanly with deterministic planHash, detects merchant collisions, and applies with zero collateral damage", async () => {
    const v1Input: InspectExtensionInput = {
      appSlug: "loyalty_rewards",
      version: "1.0.0",
      pinnedSha: PIN_1,
      manifestSha256: SHA_A,
      extension: {
        required: true,
        configFragments: [
          {
            path: "convert/rulesets.json",
            content: { rulesets: [makeAppRuleset("rs_loyalty_upsell")] },
          },
          {
            path: "convert/ui.json",
            content: {
              resources: {
                blocks: [makeAppBlock("blk_loyalty_upsell", "rs_loyalty_upsell")],
                promo_placements: [makeAppPromo("promo_loyalty_bar")],
                survey_questions: [makeAppSurvey("srv_loyalty_nps")],
                landing_pages: [
                  makeAppLandingPage("lp_loyalty_hub", "loyalty-hub", "rs_loyalty_upsell"),
                ],
              },
            },
          },
        ],
      },
    };

    const inspect1 = await inspectAppExtension(db.pool, tenantA, v1Input);
    // Reversing fragment order produces the exact same deterministic planHash and diff.
    const inspectReversed = await inspectAppExtension(db.pool, tenantA, {
      ...v1Input,
      extension: {
        ...v1Input.extension,
        configFragments: v1Input.extension.configFragments!.toReversed(),
      },
    });

    expect(inspect1.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(inspect1.planHash).toBe(inspectReversed.planHash);
    expect(inspect1).toMatchObject({
      ok: true,
      schema: ARCHWAY_EXTENSION_SCHEMA_ID,
      host: ARCHWAY_EXTENSION_HOST,
      tenantId: tenantA,
      appSlug: "loyalty_rewards",
      version: "1.0.0",
      pinnedSha: PIN_1,
      manifestSha256: SHA_A,
      installed: false,
      installedVersion: null,
      installable: true,
      requiresReconsent: false,
      blockers: [],
      diff: {
        added: [
          "block:blk_loyalty_upsell",
          "landing_page:lp_loyalty_hub",
          "promo_placement:promo_loyalty_bar",
          "ruleset:rs_loyalty_upsell",
          "survey_question:srv_loyalty_nps",
        ],
        updated: [],
        removed: [],
        unchanged: [],
      },
      ownedResources: {
        blocks: ["blk_loyalty_upsell"],
        rulesets: ["rs_loyalty_upsell"],
        promoPlacements: ["promo_loyalty_bar"],
        surveyQuestions: ["srv_loyalty_nps"],
        landingPages: ["lp_loyalty_hub"],
      },
    });

    // Wrong expectedPlanHash fails with 409 PLAN_HASH_MISMATCH and writes nothing.
    await expect(
      applyAppExtension(
        db.pool,
        tenantA,
        { ...v1Input, expectedPlanHash: "0".repeat(64) },
        { actor: "person:alice" },
      ),
    ).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
      status: 409,
    });

    // Failing beforeCommit rolls back both profile and installed_app_extensions atomically.
    await expect(
      applyAppExtension(
        db.pool,
        tenantA,
        { ...v1Input, expectedPlanHash: inspect1.planHash },
        {
          actor: "person:alice",
          beforeCommit: async () => {
            throw new Error("simulated function sync failure");
          },
        },
      ),
    ).rejects.toThrow("simulated function sync failure");
    expect((await listInstalledExtensions(db.pool, tenantA)).extensions).toEqual([]);
    expect((await exportProfile(db.pool, tenantA)).version).toBe(1);

    // Real apply with matching expectedPlanHash succeeds and preserves all merchant resources.
    const hookCalls: Array<{ version: number; dryRun: boolean; noOp: boolean }> = [];
    const applied = await applyAppExtension(
      db.pool,
      tenantA,
      { ...v1Input, expectedPlanHash: inspect1.planHash },
      {
        actor: "person:alice",
        beforeCommit: async (res) => {
          hookCalls.push({ version: res.version, dryRun: res.dryRun, noOp: res.noOp });
        },
      },
    );
    expect(applied).toMatchObject({
      ok: true,
      schema: ARCHWAY_EXTENSION_SCHEMA_ID,
      host: ARCHWAY_EXTENSION_HOST,
      tenantId: tenantA,
      appSlug: "loyalty_rewards",
      version: "1.0.0",
      pinnedSha: PIN_1,
      manifestSha256: SHA_A,
      planHash: inspect1.planHash,
      applied: true,
      noOp: false,
      configVersion: 2,
      installedBy: "person:alice",
    });
    expect(hookCalls).toEqual([{ version: 2, dryRun: false, noOp: false }]);

    // Verify all merchant resources survived intact alongside extension resources.
    const exported = await exportProfile(db.pool, tenantA);
    expect(exported.version).toBe(2);
    expect(exported.profile.blocks.map((b) => b.key)).toContain("blk_ty_upsell");
    expect(exported.profile.blocks.map((b) => b.key)).toContain("blk_loyalty_upsell");
    expect(exported.profile.rulesets.map((r) => r.id)).toContain("rs_ty_upsell");
    expect(exported.profile.rulesets.map((r) => r.id)).toContain("rs_loyalty_upsell");
    expect(exported.profile.promoPlacements?.map((p) => p.key)).toEqual([
      "merchant_free_ship",
      "promo_loyalty_bar",
    ]);
    expect(exported.profile.surveys.map((s) => s.key)).toEqual(["srv_hdyhau", "srv_loyalty_nps"]);
    expect(exported.profile.landingPages.map((lp) => lp.key)).toEqual([
      "lp_holiday_gift",
      "lp_loyalty_hub",
    ]);

    // Verify config_audit_log recorded the change under the authenticated actor.
    const auditActors = await withTenantTransaction(db.pool, tenantA, async (client) => {
      const res = await client.query<{ to_version: number; actor: string }>(
        "select to_version, actor from convert.config_audit_log order by to_version asc",
      );
      return res.rows;
    });
    expect(auditActors).toEqual([
      { to_version: 1, actor: "merchant-admin" },
      { to_version: 2, actor: "person:alice" },
    ]);

    // Re-inspecting identical v1 reports installed: true, requiresReconsent: false, all unchanged.
    const reInspect = await inspectAppExtension(db.pool, tenantA, v1Input);
    expect(reInspect.installed).toBe(true);
    expect(reInspect.installedVersion).toBe("1.0.0");
    expect(reInspect.requiresReconsent).toBe(false);
    expect(reInspect.diff).toEqual({
      added: [],
      updated: [],
      removed: [],
      unchanged: [
        "block:blk_loyalty_upsell",
        "landing_page:lp_loyalty_hub",
        "promo_placement:promo_loyalty_bar",
        "ruleset:rs_loyalty_upsell",
        "survey_question:srv_loyalty_nps",
      ],
    });

    // Re-applying identical v1 is a clean noOp (config_version stays 2).
    const reApplied = await applyAppExtension(
      db.pool,
      tenantA,
      { ...v1Input, expectedPlanHash: reInspect.planHash },
      { actor: "person:alice" },
    );
    expect(reApplied.applied).toBe(false);
    expect(reApplied.noOp).toBe(true);
    expect(reApplied.configVersion).toBe(2);
  });

  it("blocks collisions with merchant resources and sibling-app resources on inspect and refuses apply with 409", async () => {
    const merchantCollision: InspectExtensionInput = {
      appSlug: "rogue_pack",
      version: "1.0.0",
      manifestSha256: SHA_B,
      extension: {
        configFragments: [
          {
            path: "collide.json",
            content: {
              blocks: [makeAppBlock("blk_ty_upsell", "rs_ty_upsell", "Hijacked merchant block")],
              landing_pages: [
                makeAppLandingPage("lp_rogue_slug", "holiday-gift-guide", "rs_ty_upsell"),
              ],
            },
          },
        ],
      },
    };
    const inspectedMerchant = await inspectAppExtension(db.pool, tenantA, merchantCollision);
    expect(inspectedMerchant.installable).toBe(false);
    expect(inspectedMerchant.blockers).toEqual([
      expect.objectContaining({
        code: "RESOURCE_KEY_CONFLICT",
        resource: "block:blk_ty_upsell",
        owner: "merchant",
      }),
      expect.objectContaining({
        code: "LANDING_PAGE_SLUG_CONFLICT",
        resource: "landing_page:lp_rogue_slug",
        owner: "merchant",
      }),
    ]);

    await expect(
      applyAppExtension(db.pool, tenantA, merchantCollision, { actor: "person:alice" }),
    ).rejects.toMatchObject({
      code: "RESOURCE_KEY_CONFLICT",
      status: 409,
    });

    // Sibling app trying to overwrite loyalty_rewards's block is also blocked with owner = "loyalty_rewards".
    const siblingCollision: ApplyExtensionInput = {
      appSlug: "sibling_pack",
      version: "1.0.0",
      manifestSha256: SHA_B,
      extension: {
        configFragments: [
          {
            path: "sibling.json",
            content: {
              blocks: [makeAppBlock("blk_loyalty_upsell", "rs_loyalty_upsell", "Stolen")],
            },
          },
        ],
      },
    };
    const inspectedSibling = await inspectAppExtension(db.pool, tenantA, siblingCollision);
    expect(inspectedSibling.installable).toBe(false);
    expect(inspectedSibling.blockers).toEqual([
      expect.objectContaining({
        code: "RESOURCE_KEY_CONFLICT",
        resource: "block:blk_loyalty_upsell",
        owner: "loyalty_rewards",
      }),
    ]);
    await expect(
      applyAppExtension(
        db.pool,
        tenantA,
        { ...siblingCollision, expectedPlanHash: inspectedSibling.planHash },
        { actor: "person:alice" },
      ),
    ).rejects.toMatchObject({
      code: "RESOURCE_KEY_CONFLICT",
      status: 409,
    });
  });

  it("upgrades an extension (adds, updates, prunes owned keys) without disturbing merchant or sibling apps", async () => {
    // First install an independent sibling app on Tenant A.
    await applyAppExtension(
      db.pool,
      tenantA,
      {
        appSlug: "sibling_pack",
        version: "1.0.0",
        manifestSha256: SHA_B,
        extension: {
          configFragments: [
            {
              path: "sibling.json",
              content: { promo_placements: [makeAppPromo("promo_sibling_bar", "Sibling promo")] },
            },
          ],
        },
      },
      { actor: "person:bob" },
    );

    // Upgrade loyalty_rewards to 2.0.0:
    // - updates blk_loyalty_upsell heading
    // - keeps rs_loyalty_upsell unchanged
    // - adds blk_loyalty_v2
    // - removes promo_loyalty_bar, srv_loyalty_nps, lp_loyalty_hub
    const v2Input: InspectExtensionInput = {
      appSlug: "loyalty_rewards",
      version: "2.0.0",
      pinnedSha: PIN_2,
      manifestSha256: SHA_C,
      extension: {
        configFragments: [
          {
            path: "convert/v2.json",
            content: {
              rulesets: [makeAppRuleset("rs_loyalty_upsell")],
              blocks: [
                makeAppBlock("blk_loyalty_upsell", "rs_loyalty_upsell", "Upgraded v2 heading"),
                makeAppBlock("blk_loyalty_v2", "rs_loyalty_upsell", "Brand new v2 block"),
              ],
            },
          },
        ],
      },
    };

    const planV2 = await inspectAppExtension(db.pool, tenantA, v2Input);
    expect(planV2.installed).toBe(true);
    expect(planV2.installedVersion).toBe("1.0.0");
    expect(planV2.installable).toBe(true);
    expect(planV2.requiresReconsent).toBe(true);
    expect(planV2.diff).toEqual({
      added: ["block:blk_loyalty_v2"],
      updated: ["block:blk_loyalty_upsell"],
      removed: [
        "landing_page:lp_loyalty_hub",
        "promo_placement:promo_loyalty_bar",
        "survey_question:srv_loyalty_nps",
      ],
      unchanged: ["ruleset:rs_loyalty_upsell"],
    });

    const upgraded = await applyAppExtension(
      db.pool,
      tenantA,
      { ...v2Input, expectedPlanHash: planV2.planHash },
      { actor: "person:alice" },
    );
    expect(upgraded.applied).toBe(true);
    expect(upgraded.version).toBe("2.0.0");
    expect(upgraded.pinnedSha).toBe(PIN_2);
    expect(upgraded.ownedResources).toEqual({
      blocks: ["blk_loyalty_upsell", "blk_loyalty_v2"],
      rulesets: ["rs_loyalty_upsell"],
      promoPlacements: [],
      surveyQuestions: [],
      landingPages: [],
    });

    const exported = await exportProfile(db.pool, tenantA);
    expect(exported.profile.blocks.map((b) => b.key)).toContain("blk_ty_upsell");
    expect(exported.profile.blocks.map((b) => b.key)).toContain("blk_loyalty_upsell");
    expect(exported.profile.blocks.map((b) => b.key)).toContain("blk_loyalty_v2");
    const updatedBlk = exported.profile.blocks.find((b) => b.key === "blk_loyalty_upsell");
    expect(updatedBlk?.blockType === "upsell_offer" ? updatedBlk.heading : null).toBe(
      "Upgraded v2 heading",
    );
    // Pruned loyalty resources are gone, while merchant and sibling_pack promos remain intact.
    expect(exported.profile.promoPlacements?.map((p) => p.key)).toEqual([
      "merchant_free_ship",
      "promo_sibling_bar",
    ]);
    expect(exported.profile.surveys.map((s) => s.key)).toEqual(["srv_hdyhau"]);
    expect(exported.profile.landingPages.map((lp) => lp.key)).toEqual(["lp_holiday_gift"]);
  });

  it("uninstalls only app-owned resources, leaves merchant and sibling resources intact, and is idempotent", async () => {
    const removed = await uninstallAppExtension(
      db.pool,
      tenantA,
      { appSlug: "loyalty_rewards" },
      { actor: "person:alice" },
    );
    expect(removed).toMatchObject({
      ok: true,
      schema: ARCHWAY_EXTENSION_SCHEMA_ID,
      host: ARCHWAY_EXTENSION_HOST,
      tenantId: tenantA,
      appSlug: "loyalty_rewards",
      uninstalled: true,
      removed: {
        blocks: 2,
        rulesets: 1,
        promoPlacements: 0,
        surveyQuestions: 0,
        landingPages: 0,
      },
    });

    const exported = await exportProfile(db.pool, tenantA);
    expect(exported.profile.blocks.map((b) => b.key)).not.toContain("blk_loyalty_upsell");
    expect(exported.profile.blocks.map((b) => b.key)).not.toContain("blk_loyalty_v2");
    expect(exported.profile.rulesets.map((r) => r.id)).not.toContain("rs_loyalty_upsell");
    // Merchant & sibling_pack resources remain intact!
    expect(exported.profile.blocks.map((b) => b.key)).toContain("blk_ty_upsell");
    expect(exported.profile.promoPlacements?.map((p) => p.key)).toEqual([
      "merchant_free_ship",
      "promo_sibling_bar",
    ]);

    const remainingList = await listInstalledExtensions(db.pool, tenantA);
    expect(remainingList.extensions.map((e) => e.appSlug)).toEqual(["sibling_pack"]);

    // Second uninstall is idempotent.
    const secondUninstall = await uninstallAppExtension(
      db.pool,
      tenantA,
      { appSlug: "loyalty_rewards" },
      { actor: "person:alice" },
    );
    expect(secondUninstall).toEqual({
      ok: true,
      schema: ARCHWAY_EXTENSION_SCHEMA_ID,
      host: ARCHWAY_EXTENSION_HOST,
      tenantId: tenantA,
      appSlug: "loyalty_rewards",
      uninstalled: false,
      removed: {},
    });
  });

  it("enforces PG18 FORCE ROW LEVEL SECURITY isolation across tenants on convert.installed_app_extensions", async () => {
    // Tenant A has sibling_pack; Tenant B sees zero extensions.
    expect((await listInstalledExtensions(db.pool, tenantB)).extensions).toEqual([]);

    // Tenant B can install the exact same app_slug and resource keys independently without collision.
    const appliedB = await applyAppExtension(
      db.pool,
      tenantB,
      {
        appSlug: "sibling_pack",
        version: "1.0.0",
        manifestSha256: SHA_B,
        extension: {
          configFragments: [
            {
              path: "sibling.json",
              content: { promo_placements: [makeAppPromo("promo_sibling_bar", "Tenant B promo")] },
            },
          ],
        },
      },
      { actor: "person:tenant-b" },
    );
    expect(appliedB.applied).toBe(true);

    // Direct SQL under convert_app with unset tenant sees 0 rows and refuses insert (42501).
    const client = await db.pool.connect();
    try {
      await client.query("begin");
      await client.query(`set local role ${CONVERT_APP_ROLE}`);
      const countRes = await client.query<{ count: string }>(
        "select count(*)::text as count from convert.installed_app_extensions",
      );
      expect(Number(countRes.rows[0]?.count)).toBe(0);

      let insertErr: unknown;
      try {
        await client.query(
          `insert into convert.installed_app_extensions
             (workspace_id, app_slug, version, manifest_sha256, plan_hash, installed_by)
           values ($1, 'forged_app', '1.0.0', $2, $2, 'attacker')`,
          [tenantA, SHA_A],
        );
      } catch (error) {
        insertErr = error;
      }
      expect(isPgError(insertErr, "42501")).toBe(true);
      await client.query("rollback");
    } finally {
      client.release();
    }

    // Tenant A transaction cannot read, update, delete, or insert Tenant B's extension rows.
    await withTenantTransaction(db.pool, tenantA, async (tx) => {
      const readB = await tx.query(
        "select app_slug from convert.installed_app_extensions where workspace_id = $1",
        [tenantB],
      );
      expect(readB.rowCount).toBe(0);

      const updateB = await tx.query(
        "update convert.installed_app_extensions set version = '9.9.9' where workspace_id = $1",
        [tenantB],
      );
      expect(updateB.rowCount).toBe(0);

      const deleteB = await tx.query(
        "delete from convert.installed_app_extensions where workspace_id = $1",
        [tenantB],
      );
      expect(deleteB.rowCount).toBe(0);

      let crossInsertErr: unknown;
      try {
        await tx.query(
          `insert into convert.installed_app_extensions
             (workspace_id, app_slug, version, manifest_sha256, plan_hash, installed_by)
           values ($1, 'cross_app', '1.0.0', $2, $2, 'attacker')`,
          [tenantB, SHA_A],
        );
      } catch (error) {
        crossInsertErr = error;
      }
      expect(isPgError(crossInsertErr, "42501")).toBe(true);
    });

    // Confirm Tenant B's row is completely untouched.
    const listB = await listInstalledExtensions(db.pool, tenantB);
    expect(listB.extensions).toHaveLength(1);
    expect(listB.extensions[0]?.version).toBe("1.0.0");
  });

  it("refuses uninstall with 409 RESOURCE_DEPENDENCY_CONFLICT if a merchant block depends on an app-owned ruleset", async () => {
    const depTenant = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:5551003",
      host: "shopify",
      deployment: "shopify",
      shopId: "5551003",
      displayName: "Dependency Tenant",
    });

    await applyAppExtension(
      db.pool,
      depTenant.tenantId,
      {
        appSlug: "rules_provider",
        version: "1.0.0",
        manifestSha256: SHA_A,
        extension: {
          configFragments: [
            { path: "rules.json", content: { rulesets: [makeAppRuleset("rs_shared_dep")] } },
          ],
        },
      },
      { actor: "person:alice" },
    );

    const exported = await exportProfile(db.pool, depTenant.tenantId);
    await applyProfile(
      db.pool,
      depTenant.tenantId,
      {
        ...exported.profile,
        blocks: [...exported.profile.blocks, makeAppBlock("blk_merchant_dep", "rs_shared_dep")],
      },
      { expectedVersion: exported.version, actor: "merchant-admin" },
    );

    await expect(
      uninstallAppExtension(
        db.pool,
        depTenant.tenantId,
        { appSlug: "rules_provider" },
        { actor: "person:alice" },
      ),
    ).rejects.toMatchObject({
      code: "RESOURCE_DEPENDENCY_CONFLICT",
      status: 409,
    });

    // Extension remains installed and config remains valid.
    expect((await listInstalledExtensions(db.pool, depTenant.tenantId)).extensions).toHaveLength(1);
  });

  it("enforces WCAG 2.1 AA Brand Kit contrast on newly added or changed extension pages while keeping unchanged stored pages readable", async () => {
    const contrastTenant = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:5551004",
      host: "shopify",
      deployment: "shopify",
      shopId: "5551004",
      displayName: "Contrast Extension Tenant",
    });
    const lowContrastKit = {
      ...DEFAULT_BRAND_KIT,
      mode: "custom" as const,
      colors: { ...DEFAULT_BRAND_KIT.colors, accent: "#fde68a", accentFg: "#ffffff" },
    };
    const lowContrastPage = {
      ...makeAppLandingPage("lp_ext_contrast", "ext-contrast", "rs_ext_contrast"),
      brandKit: lowContrastKit,
    };

    // 1. Inspecting and applying a brand-new extension with a low-contrast Brand Kit refuses with 422
    const newLowContrastInput: InspectExtensionInput = {
      appSlug: "contrast_app",
      version: "1.0.0",
      manifestSha256: SHA_A,
      extension: {
        configFragments: [
          {
            path: "convert/pages.json",
            content: {
              rulesets: [makeAppRuleset("rs_ext_contrast")],
              landing_pages: [lowContrastPage],
            },
          },
        ],
      },
    };
    await expect(
      inspectAppExtension(db.pool, contrastTenant.tenantId, newLowContrastInput),
    ).rejects.toMatchObject({
      code: "INVALID_FRAGMENT",
      status: 422,
    });
    await expect(
      applyAppExtension(db.pool, contrastTenant.tenantId, newLowContrastInput, {
        actor: "person:alice",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_FRAGMENT",
      status: 422,
    });

    // 2. Simulate an extension that was already installed BEFORE contrast enforcement: install a
    // valid version first, then persist a legacy low-contrast brandKit directly via applyProfile
    // (as existed prior to this PR), and verify re-inspecting / upgrading an unrelated ruleset
    // succeeds when the stored landing page's brandKit is unchanged, while modifying it to a
    // different low-contrast brandKit still fails with 422.
    const validInstall = await applyAppExtension(
      db.pool,
      contrastTenant.tenantId,
      {
        appSlug: "contrast_app",
        version: "1.0.0",
        manifestSha256: SHA_A,
        extension: {
          configFragments: [
            {
              path: "convert/pages.json",
              content: {
                rulesets: [makeAppRuleset("rs_ext_contrast")],
                landing_pages: [
                  makeAppLandingPage("lp_ext_contrast", "ext-contrast", "rs_ext_contrast"),
                ],
              },
            },
          ],
        },
      },
      { actor: "person:alice" },
    );
    expect(validInstall.applied).toBe(true);

    const stored = await exportProfile(db.pool, contrastTenant.tenantId);
    await applyProfile(
      db.pool,
      contrastTenant.tenantId,
      {
        ...stored.profile,
        landingPages: stored.profile.landingPages.map((lp) =>
          lp.key === "lp_ext_contrast" ? { ...lp, brandKit: lowContrastKit } : lp,
        ),
      },
      { expectedVersion: stored.version, actor: "legacy-migration" },
    );

    // Re-inspecting & upgrading an unrelated ruleset while keeping the existing stored brandKit unchanged succeeds
    const unchangedUpgrade = await applyAppExtension(
      db.pool,
      contrastTenant.tenantId,
      {
        appSlug: "contrast_app",
        version: "1.1.0",
        manifestSha256: SHA_B,
        extension: {
          configFragments: [
            {
              path: "convert/pages.json",
              content: {
                rulesets: [makeAppRuleset("rs_ext_contrast", "var_ext_2")],
                landing_pages: [lowContrastPage],
              },
            },
          ],
        },
      },
      { actor: "person:alice" },
    );
    expect(unchangedUpgrade.applied).toBe(true);

    // Changing the brandKit to a DIFFERENT low-contrast kit is still refused with 422
    await expect(
      inspectAppExtension(db.pool, contrastTenant.tenantId, {
        appSlug: "contrast_app",
        version: "1.2.0",
        manifestSha256: SHA_C,
        extension: {
          configFragments: [
            {
              path: "convert/pages.json",
              content: {
                rulesets: [makeAppRuleset("rs_ext_contrast", "var_ext_2")],
                landing_pages: [
                  {
                    ...lowContrastPage,
                    brandKit: {
                      ...lowContrastKit,
                      colors: { ...lowContrastKit.colors, accent: "#fef08a" },
                    },
                  },
                ],
              },
            },
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_FRAGMENT",
      status: 422,
    });
  });
});
