import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  applyProfile,
  promoteExperimentWinner,
  ExperimentNotFoundError,
  ConfigConflictError,
  ConfigValidationError,
  exportProfile,
  planProfile,
} from "../src/service.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

describe("ConvertConfigService on PostgreSQL 18 with FORCE RLS", () => {
  let db: TestDb;
  let tenantAId: string;
  let tenantBId: string;

  beforeAll(async () => {
    db = await createTestDb();
    const tA = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:987654321",
      host: "shopify",
      deployment: "shopify",
      shopId: "987654321",
      displayName: "Tenant A",
    });
    const tB = await provisionTenant(db.pool, {
      tenantKey: "shop:commerce:demo.archwaycommerce.test:42",
      host: "commerce",
      deployment: "demo.archwaycommerce.test",
      shopId: "42",
      displayName: "Tenant B",
    });
    tenantAId = tA.tenantId;
    tenantBId = tB.tenantId;
  });

  afterAll(async () => {
    await db.drop();
  });

  it("supports fresh-tenant export -> apply no-op and dry-run plan without mutating the database", async () => {
    const initialExport = await exportProfile(db.pool, tenantAId);
    expect(initialExport.version).toBe(0);

    // Round-tripping the fresh tenant's exported profile with expectedDigest MUST succeed as a no-op.
    const freshNoOp = await applyProfile(db.pool, tenantAId, initialExport.profile, {
      expectedVersion: initialExport.version,
      expectedDigest: initialExport.digest,
      actor: "test-operator",
    });
    expect(freshNoOp.applied).toBe(false);
    expect(freshNoOp.noOp).toBe(true);
    expect(freshNoOp.version).toBe(0);

    const profile = makeSampleProfile();
    const planned = await planProfile(db.pool, tenantAId, profile);
    expect(planned.currentVersion).toBe(0);
    expect(planned.currentDigest).toBe(initialExport.digest);
    expect(planned.plan.valid).toBe(true);
    expect(planned.plan.hasChanges).toBe(true);

    const dryApplied = await applyProfile(db.pool, tenantAId, profile, {
      expectedVersion: 0,
      expectedDigest: initialExport.digest,
      actor: "test-operator",
      dryRun: true,
    });
    expect(dryApplied.applied).toBe(false);
    expect(dryApplied.dryRun).toBe(true);
    expect(dryApplied.version).toBe(0);
    expect(dryApplied.digest).toBe(initialExport.digest);
  });

  it("requires expectedVersion/expectedDigest unless force=true and rejects PII in actor", async () => {
    await expect(
      applyProfile(db.pool, tenantAId, makeSampleProfile(), {
        actor: "ci-deployer",
      }),
    ).rejects.toBeInstanceOf(ConfigValidationError);

    await expect(
      applyProfile(db.pool, tenantAId, makeSampleProfile(), {
        expectedVersion: 0,
        actor: "jane.doe@merchant.example",
      }),
    ).rejects.toBeInstanceOf(ConfigValidationError);
  });

  it("applies, exports deterministically, round-trips as a no-op, and records audit logs", async () => {
    const profile = makeSampleProfile();

    profile.experiments[0]!.guardrails = {
      minExposuresPerArm: 500,
      minConversionsPerArm: 20,
      minWinProbability: 0.95,
    };
    profile.landingPages[0]!.attributeBinding = {
      mode: "requires_configuration",
      configuratorFlowKey: "choose",
    };
    profile.landingPages[0]!.flowBindings = {
      hero_primary: { configuratorFlowKey: "choose", entryRoute: "/choose", returnToCart: true },
    };
    profile.surveys[0]!.questionType = "multi_response";
    profile.surveys[0]!.targetProductIds = ["product-1"];
    profile.surveys[0]!.targetCountries = ["US"];
    profile.surveys[0]!.excludeOrderTags = ["renewal"];
    profile.surveys[0]!.followUpQuestions = [
      {
        parentOptionKey: "friend",
        prompt: "Who recommended us?",
        options: [{ key: "family", label: "Family" }],
        allowFreeText: false,
        metafieldKey: "referral_type",
      },
    ];

    const first = await applyProfile(db.pool, tenantAId, profile, {
      expectedVersion: 0,
      actor: "ci-deployer",
    });
    expect(first.applied).toBe(true);
    expect(first.noOp).toBe(false);
    expect(first.version).toBe(1);

    const exported = await exportProfile(db.pool, tenantAId);
    expect(exported.version).toBe(1);
    expect(exported.digest).toBe(first.digest);
    expect(exported.profile.surveys).toEqual(profile.surveys);
    expect(exported.profile.experiments).toEqual(profile.experiments);
    expect(exported.profile.landingPages[0]?.attributeBinding).toEqual(
      profile.landingPages[0]?.attributeBinding,
    );
    expect(exported.profile.landingPages[0]?.flowBindings).toEqual(
      profile.landingPages[0]?.flowBindings,
    );

    const second = await applyProfile(db.pool, tenantAId, exported.profile, {
      expectedVersion: 1,
      expectedDigest: exported.digest,
      actor: "ci-deployer",
    });
    expect(second.applied).toBe(false);
    expect(second.noOp).toBe(true);
    expect(second.version).toBe(1);

    const auditCount = await withTenantTransaction(db.pool, tenantAId, async (client) => {
      const res = await client.query<{ count: string }>(
        "select count(*)::text as count from convert.config_audit_log",
      );
      return Number(res.rows[0]?.count ?? 0);
    });
    expect(auditCount).toBe(1);
  });

  it("enforces optimistic concurrency via expectedVersion and expectedDigest", async () => {
    const updated = makeSampleProfile();
    updated.surveys[0]!.prompt = "How did you first find us?";

    await expect(
      applyProfile(db.pool, tenantAId, updated, {
        expectedVersion: 0,
        actor: "stale-client",
      }),
    ).rejects.toBeInstanceOf(ConfigConflictError);

    await expect(
      applyProfile(db.pool, tenantAId, updated, {
        expectedVersion: 1,
        expectedDigest: "0000000000000000000000000000000000000000000000000000000000000000",
        actor: "stale-digest-client",
      }),
    ).rejects.toBeInstanceOf(ConfigConflictError);
  });

  it("supports transactional landing page slug swaps and preserves historical survey responses on survey removal", async () => {
    // Seed a historical survey response and two landing pages first.
    const twoPages = makeSampleProfile();
    twoPages.landingPages.push({
      key: "lp_spring_gift",
      slug: "spring-gift-guide",
      title: "Spring Gift Guide",
      cmsDocumentRef: "cms://documents/spring-gift-guide",
      offerBindings: [],
      targeting: {},
      enabled: true,
    });
    const v2 = await applyProfile(db.pool, tenantAId, twoPages, {
      expectedVersion: 1,
      actor: "admin-ui",
    });
    expect(v2.version).toBe(2);
    expect((await exportProfile(db.pool, tenantAId)).profile.surveys).toEqual(twoPages.surveys);

    await withTenantTransaction(db.pool, tenantAId, async (client) => {
      const sq = await client.query<{ survey_id: string }>(
        `select survey_id::text from convert.survey_questions where key = 'srv_hdyhau'`,
      );
      await client.query(
        `insert into convert.survey_responses
          (tenant_id, survey_id, survey_key, order_id, selected_option_key)
         values ($1, $2, 'srv_hdyhau', 'order_historical_1', 'tiktok')`,
        [tenantAId, sq.rows[0]!.survey_id],
      );
    });

    // Swap slugs between the two landing pages AND remove the survey + survey_card block.
    const swapped = makeSampleProfile();
    swapped.blocks = swapped.blocks.filter((b) => b.key !== "blk_ty_survey");
    swapped.surveys = [];
    swapped.landingPages = [
      {
        ...twoPages.landingPages[0]!,
        slug: "spring-gift-guide",
      },
      {
        ...twoPages.landingPages[1]!,
        slug: "holiday-gift-guide",
      },
    ];

    const v3 = await applyProfile(db.pool, tenantAId, swapped, {
      expectedVersion: 2,
      actor: "admin-ui",
    });
    expect(v3.applied).toBe(true);
    expect(v3.version).toBe(3);

    // Historical survey response MUST survive config removal!
    const responses = await withTenantTransaction(db.pool, tenantAId, async (client) => {
      const res = await client.query<{ survey_id: string | null; order_id: string }>(
        `select survey_id::text, order_id from convert.survey_responses`,
      );
      return res.rows;
    });
    expect(responses).toEqual([{ survey_id: null, order_id: "order_historical_1" }]);

    // Tenant B remains clean and unaffected.
    const exportedB = await exportProfile(db.pool, tenantBId);
    expect(exportedB.version).toBe(0);
    expect(exportedB.profile.rulesets).toEqual([]);
  });

  it("round-trips promos and incentives and guards promotion under the tenant lock", async () => {
    const profile = makeSampleProfile();
    profile.promoPlacements = [
      { key: "bar", kind: "promo_bar", enabled: true, messages: ["Welcome"] },
    ];
    profile.surveys[0]!.incentive = { couponCode: "SAVE", label: "Thanks", autoApply: true };
    const actor = "operator";
    const initial = await exportProfile(db.pool, tenantAId);
    const applied = await applyProfile(db.pool, tenantAId, profile, {
      expectedVersion: initial.version,
      actor,
    });
    const current = await exportProfile(db.pool, tenantAId);
    expect(current.digest).toBe(applied.digest);
    expect(current.profile.promoPlacements).toEqual(profile.promoPlacements);
    expect(current.profile.surveys[0]?.incentive).toEqual(profile.surveys[0]!.incentive);
    expect((await exportProfile(db.pool, tenantBId)).profile.promoPlacements).toBeUndefined();
    const opts = {
      actor,
      experimentKey: "exp_ty_monetize",
      winnerVariantKey: "upsell_v1",
      expectedDigest: current.digest,
    };
    const promote = (overrides: Partial<typeof opts> & { expectedVersion?: number } = {}) =>
      promoteExperimentWinner(db.pool, tenantAId, { ...opts, ...overrides });
    await expect(promote({ actor: "user@example.test" })).rejects.toBeInstanceOf(
      ConfigValidationError,
    );
    await expect(promote({ expectedVersion: initial.version })).rejects.toBeInstanceOf(
      ConfigConflictError,
    );
    await expect(promote({ experimentKey: "absent" })).rejects.toBeInstanceOf(
      ExperimentNotFoundError,
    );
    await expect(promote({ winnerVariantKey: "control" })).rejects.toBeInstanceOf(
      ConfigValidationError,
    );
    expect((await exportProfile(db.pool, tenantAId)).version).toBe(current.version);
    for (const status of ["draft", "archived", "concluded"] as const) {
      const desired = makeSampleProfile();
      desired.experiments[0]!.status = status;
      if (status === "concluded") desired.experiments[0]!.winnerVariantKey = "upsell_v1";
      const next = await applyProfile(db.pool, tenantAId, desired, {
        actor,
        expectedDigest: opts.expectedDigest,
      });
      opts.expectedDigest = next.digest;
      if (status === "concluded") {
        await expect(promote({ winnerVariantKey: "different" })).rejects.toBeInstanceOf(
          ConfigConflictError,
        );
        await expect(promote()).resolves.toMatchObject({
          promoted: false,
          noOp: true,
          version: next.version,
        });
      } else await expect(promote()).rejects.toBeInstanceOf(ConfigValidationError);
    }
    const after = await exportProfile(db.pool, tenantAId);
    expect(after.profile.promoPlacements).toBeUndefined();
    expect(after.profile.surveys[0]?.incentive).toBeUndefined();
  });
});
