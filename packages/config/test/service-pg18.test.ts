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
  InactiveExperimentError,
  InvalidWinnerError,
  PromotionGuardrailError,
} from "../src/service.ts";
import { ConfigV1Error, toConvertConfigV1, validateConvertConfigV1 } from "../src/envelope-v1.ts";
import { parseConvertProfile } from "../src/schema.ts";
import { applyConfigV1, diffConfigV1, exportConfigV1 } from "../src/service-v1.ts";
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
          (workspace_id, survey_id, survey_key, order_id, selected_option_key)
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

describe("immutable host binding and experiment promotion parity on PostgreSQL 18", () => {
  let db: TestDb;
  let seq = 0;
  const actor = "test-operator";

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  async function provisioned(binding: { clientId?: string } = {}) {
    seq += 1;
    const shopId = `98765${seq}`;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
      ...(binding.clientId === undefined ? {} : { clientId: binding.clientId }),
    });
    const profile = makeSampleProfile();
    profile.host = {
      ...profile.host,
      shopId,
      // One active Shopify tenant per shop domain.
      shopDomain: `demo-merchant-${shopId}.myshopify.com`,
      ...(binding.clientId === undefined ? {} : { clientId: binding.clientId }),
    };
    const applied = await applyProfile(db.pool, tenant.tenantId, profile, {
      expectedVersion: 0,
      actor,
    });
    return { tenantId: tenant.tenantId, profile, shopId, version: applied.version };
  }

  it.each([
    ["host.adapter", (h: Record<string, unknown>) => ({ ...h, adapter: "commerce" })],
    ["host.shopId", (h: Record<string, unknown>) => ({ ...h, shopId: "11111" })],
    ["host.clientId", (h: Record<string, unknown>) => ({ ...h, clientId: "client-b" })],
  ])("rejects changing %s on both plan and apply", async (field, mutate) => {
    const { tenantId, profile, version } = await provisioned({ clientId: "client-a" });
    const desired = {
      ...profile,
      host: mutate(profile.host as unknown as Record<string, unknown>),
    };
    const message = `${field} cannot be changed after tenant provisioning`;

    const planned = await planProfile(db.pool, tenantId, desired);
    expect(planned.plan.valid).toBe(false);
    expect(planned.plan.validationErrors).toContain(message);

    for (const dryRun of [true, false]) {
      const attempt = applyProfile(db.pool, tenantId, desired, {
        expectedVersion: version,
        actor,
        dryRun,
      });
      await expect(attempt).rejects.toBeInstanceOf(ConfigValidationError);
      await expect(attempt).rejects.toMatchObject({ errors: expect.arrayContaining([message]) });
    }
    expect((await exportProfile(db.pool, tenantId)).version).toBe(version);
    const row = await db.pool.query<{ host: string; deployment: string; shop_id: string }>(
      "select host, deployment, shop_id from convert.tenants where workspace_id = $1",
      [tenantId],
    );
    expect(row.rows[0]).toMatchObject({ host: "shopify", deployment: "shopify" });
  });

  it("rejects changing host.deployment on both plan and apply", async () => {
    seq += 1;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:commerce:a.example.com:${seq}`,
      host: "commerce",
      deployment: "a.example.com",
      shopId: String(seq),
    });
    const profile = makeSampleProfile();
    profile.host = {
      ...profile.host,
      adapter: "commerce",
      deployment: "a.example.com",
      shopId: String(seq),
    };
    await applyProfile(db.pool, tenant.tenantId, profile, { expectedVersion: 0, actor });
    const desired = { ...profile, host: { ...profile.host, deployment: "b.example.com" } };
    const message = "host.deployment cannot be changed after tenant provisioning";
    const planned = await planProfile(db.pool, tenant.tenantId, desired);
    expect(planned.plan.valid).toBe(false);
    expect(planned.plan.validationErrors).toContain(message);
    await expect(
      applyProfile(db.pool, tenant.tenantId, desired, { expectedVersion: 1, actor }),
    ).rejects.toMatchObject({ errors: [message] });
  });

  it("binds a previously unset shop id once and then keeps it", async () => {
    seq += 1;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:unbound${seq}`,
      host: "shopify",
      deployment: "shopify",
    });
    const profile = makeSampleProfile();
    await applyProfile(db.pool, tenant.tenantId, profile, { expectedVersion: 0, actor });
    const bound = await db.pool.query<{ shop_id: string }>(
      "select shop_id from convert.tenants where workspace_id = $1",
      [tenant.tenantId],
    );
    expect(bound.rows[0]?.shop_id).toBe(profile.host.shopId);
    await expect(
      applyProfile(
        db.pool,
        tenant.tenantId,
        { ...profile, host: { ...profile.host, shopId: "222" } },
        { expectedVersion: 1, actor },
      ),
    ).rejects.toBeInstanceOf(ConfigValidationError);
  });

  it.each(["disconnected", "pending"] as const)(
    "never flips a %s host connection back to active when a profile is applied",
    async (status) => {
      const { tenantId, profile, version } = await provisioned();
      await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query("update convert.host_connections set status = $2 where workspace_id = $1", [
          tenantId,
          status,
        ]),
      );
      const next = structuredClone(profile);
      next.surveys[0]!.prompt = "Where did you first hear about us?";
      const result = await applyProfile(db.pool, tenantId, next, {
        expectedVersion: version,
        actor,
      });
      expect(result.applied).toBe(true);
      const rows = await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query("select status from convert.host_connections where workspace_id = $1", [
          tenantId,
        ]),
      );
      expect(rows.rows).toEqual([{ status }]);
    },
  );

  it("keeps a new host connection active on first apply", async () => {
    const { tenantId } = await provisioned();
    const rows = await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query("select status from convert.host_connections where workspace_id = $1", [
        tenantId,
      ]),
    );
    expect(rows.rows).toEqual([{ status: "active" }]);
  });

  it.each(["disconnected", "pending"])(
    "keeps a %s host connection digest-stable across export, apply, and re-apply",
    async (status) => {
      const { tenantId, profile, version } = await provisioned();
      await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query("update convert.host_connections set status = $2 where workspace_id = $1", [
          tenantId,
          status,
        ]),
      );
      const exported = await exportProfile(db.pool, tenantId);
      const changed = { ...profile, host: { ...profile.host, scopes: ["read_orders"] } };
      const applied = await applyProfile(db.pool, tenantId, changed, {
        expectedVersion: version,
        actor,
      });
      expect(applied.applied).toBe(true);
      expect(applied.digest).toBe((await exportProfile(db.pool, tenantId)).digest);
      expect(exported.digest).not.toBe(applied.digest);

      const again = await applyProfile(db.pool, tenantId, changed, {
        expectedDigest: applied.digest,
        actor,
      });
      expect(again).toMatchObject({ applied: false, noOp: true, version: applied.version });
      const rows = await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query("select status from convert.host_connections where workspace_id = $1", [
          tenantId,
        ]),
      );
      expect(rows.rows).toEqual([{ status }]);
    },
  );

  it("rejects a second holdout as a promotion winner without force", async () => {
    const { tenantId, version } = await provisioned();
    await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query(
        `update convert.experiments
         set variants_json = (
           select jsonb_agg(case when v ->> 'variantKey' = 'upsell_v1' then v || '{"isHoldout": true}'::jsonb else v end)
           from jsonb_array_elements(variants_json) v)
         where workspace_id = $1 and key = 'exp_ty_monetize'`,
        [tenantId],
      ),
    );
    await seedExposures(tenantId, "control", 200, 20);
    await seedExposures(tenantId, "upsell_v1", 200, 40);
    await expect(
      promoteExperimentWinner(db.pool, tenantId, promoteOptions(version)),
    ).rejects.toBeInstanceOf(InvalidWinnerError);
    // Under force the winner's own holdout flag marks it as control, so it concludes instead of being rejected.
    await expect(
      promoteExperimentWinner(db.pool, tenantId, promoteOptions(version, { force: true })),
    ).resolves.toMatchObject({ promoted: true, version: version + 1 });
  });

  it("resolves control from the winning variant, so an all-holdout experiment still concludes under force", async () => {
    const { tenantId, version } = await provisioned();
    await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query(
        `update convert.experiments
         set variants_json = (
           select jsonb_agg(v || '{"isHoldout": true}'::jsonb) from jsonb_array_elements(variants_json) v)
         where workspace_id = $1 and key = 'exp_ty_monetize'`,
        [tenantId],
      ),
    );
    for (const winnerVariantKey of ["control", "upsell_v1"]) {
      await expect(
        promoteExperimentWinner(db.pool, tenantId, promoteOptions(version, { winnerVariantKey })),
      ).rejects.toMatchObject({ reason: "control" });
    }
    await expect(
      promoteExperimentWinner(
        db.pool,
        tenantId,
        promoteOptions(version, { winnerVariantKey: "ghost", force: true }),
      ),
    ).rejects.toMatchObject({ reason: "unknown" });
    const forced = await promoteExperimentWinner(
      db.pool,
      tenantId,
      promoteOptions(version, { winnerVariantKey: "control", force: true }),
    );
    expect(forced).toMatchObject({ promoted: true, version: version + 1 });
  });

  async function seedExposures(
    tenantId: string,
    variant: string,
    count: number,
    conversions: number,
    batch = "a",
  ) {
    await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, is_holdout, subject_token_hash, slot, converted_at, exposed_at)
         select $1, 'exp_ty_monetize', $2, $2 = 'control', $2 || $5 || i, 'primary',
                case when i <= $3 then now() end, now()
         from generate_series(1, $4::int) i`,
        [tenantId, variant, conversions, count, batch],
      ),
    );
  }

  const promoteOptions = (version: number, extra: Record<string, unknown> = {}) => ({
    actor,
    experimentKey: "exp_ty_monetize",
    winnerVariantKey: "upsell_v1",
    expectedVersion: version,
    ...extra,
  });

  it("blocks on guardrails and SRM with the full treatment, then promotes with ended_at and an audit action", async () => {
    const { tenantId, version } = await provisioned();
    await expect(
      promoteExperimentWinner(db.pool, tenantId, promoteOptions(version)),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof PromotionGuardrailError &&
        error.treatment.treatmentVariantKey === "upsell_v1" &&
        error.guardrailReasons.length > 0,
    );
    await seedExposures(tenantId, "control", 200, 20);
    await seedExposures(tenantId, "upsell_v1", 200, 140);
    await expect(
      promoteExperimentWinner(db.pool, tenantId, promoteOptions(version)),
    ).rejects.toMatchObject({
      srmWarning: true,
    });
    expect((await exportProfile(db.pool, tenantId)).version).toBe(version);

    await seedExposures(tenantId, "upsell_v1", 600, 420, "b");
    const promoted = await promoteExperimentWinner(db.pool, tenantId, promoteOptions(version));
    expect(promoted).toMatchObject({ promoted: true, noOp: false, version: version + 1 });
    const current = await exportProfile(db.pool, tenantId);
    expect(current.digest).toBe(promoted.digest);
    expect(current.profile.experiments[0]).toMatchObject({
      status: "concluded",
      winnerVariantKey: "upsell_v1",
    });
    const rows = await withTenantTransaction(db.pool, tenantId, async (client) => {
      const experiment = await client.query(
        "select ended_at is not null as ended from convert.experiments where workspace_id = $1 and key = 'exp_ty_monetize'",
        [tenantId],
      );
      const audit = await client.query(
        "select actor, profile_digest, summary_json from convert.config_audit_log where workspace_id = $1 and to_version = $2",
        [tenantId, version + 1],
      );
      return { experiment: experiment.rows, audit: audit.rows };
    });
    expect(rows.experiment).toEqual([{ ended: true }]);
    expect(rows.audit).toMatchObject([
      {
        actor,
        profile_digest: promoted.digest,
        summary_json: {
          action: "promote_winner",
          experimentKey: "exp_ty_monetize",
          winnerVariantKey: "upsell_v1",
          force: false,
        },
      },
    ]);
  });

  it("lets force bypass guardrails and conclude on the control variant, but never an unknown one", async () => {
    const { tenantId, version } = await provisioned();
    await expect(
      promoteExperimentWinner(
        db.pool,
        tenantId,
        promoteOptions(version, { winnerVariantKey: "control" }),
      ),
    ).rejects.toMatchObject({ reason: "control", winnerVariantKey: "control" });
    await expect(
      promoteExperimentWinner(
        db.pool,
        tenantId,
        promoteOptions(version, { winnerVariantKey: "ghost", force: true }),
      ),
    ).rejects.toBeInstanceOf(InvalidWinnerError);

    const forced = await promoteExperimentWinner(
      db.pool,
      tenantId,
      promoteOptions(version, { winnerVariantKey: "control", force: true }),
    );
    expect(forced).toMatchObject({ promoted: true, version: version + 1 });
    const audit = await withTenantTransaction(db.pool, tenantId, (client) =>
      client.query("select summary_json from convert.config_audit_log where to_version = $1", [
        version + 1,
      ]),
    );
    expect(audit.rows[0]?.summary_json).toMatchObject({
      action: "promote_winner",
      force: true,
      winnerVariantKey: "control",
    });
    await expect(
      promoteExperimentWinner(db.pool, tenantId, promoteOptions(forced.version, { force: true })),
    ).rejects.toMatchObject({ name: "ExperimentConcludedError" });
  });

  it("enforces optimistic concurrency unless the caller opts out of unchecked preconditions", async () => {
    const { tenantId, version } = await provisioned();
    await expect(
      promoteExperimentWinner(db.pool, tenantId, promoteOptions(version + 5, { force: true })),
    ).rejects.toBeInstanceOf(ConfigConflictError);
    await expect(
      promoteExperimentWinner(db.pool, tenantId, {
        actor,
        experimentKey: "exp_ty_monetize",
        winnerVariantKey: "upsell_v1",
        force: true,
      }),
    ).rejects.toBeInstanceOf(ConfigValidationError);
    const unchecked = await promoteExperimentWinner(db.pool, tenantId, {
      actor,
      experimentKey: "exp_ty_monetize",
      winnerVariantKey: "upsell_v1",
      force: true,
      allowUncheckedPrecondition: true,
    });
    expect(unchecked).toMatchObject({ promoted: true, version: version + 1 });
  });

  it("refuses to promote an experiment that is not running or paused", async () => {
    const { tenantId, profile, version } = await provisioned();
    const archived = structuredClone(profile);
    archived.experiments[0]!.status = "archived";
    const next = await applyProfile(db.pool, tenantId, archived, {
      expectedVersion: version,
      actor,
    });
    await expect(
      promoteExperimentWinner(db.pool, tenantId, promoteOptions(next.version, { force: true })),
    ).rejects.toBeInstanceOf(InactiveExperimentError);
  });
});

describe("config v1 apply on PostgreSQL 18", () => {
  let db: TestDb;
  let seq = 0;
  const actor = "v1-operator";

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  /** Plans, then applies live with the reviewed revision and plan hash, exactly as a caller must. */
  async function liveApply(tenantId: string, config: unknown, prune: boolean) {
    const plan = await diffConfigV1(db.pool, tenantId, config, { prune });
    return applyConfigV1(db.pool, tenantId, config, {
      actor,
      dryRun: false,
      prune,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
    });
  }

  const shopIdOf = async (tenantId: string) =>
    (
      await db.pool.query<{ shop_id: string | null }>(
        "select shop_id from convert.tenants where workspace_id = $1",
        [tenantId],
      )
    ).rows[0]?.shop_id;

  it("keeps omitted host fields when a partial host patch is applied without prune", async () => {
    seq += 1;
    const shopId = `55500${seq}`;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
    const profile = makeSampleProfile();
    profile.host = { ...profile.host, shopId };
    await applyProfile(db.pool, tenant.tenantId, profile, { expectedVersion: 0, actor });
    const before = await exportConfigV1(db.pool, tenant.tenantId);

    const patch = {
      schema: "archway.convert.config.v1",
      schema_version: "1",
      resources: {
        host: { adapter: "shopify", deployment: "shopify", shopId, apiVersion: "2027-01" },
      },
    };
    const receipt = await liveApply(tenant.tenantId, patch, false);
    expect(receipt.applied).toBe(true);
    expect(receipt.plan.summary).toMatchObject({ update: 1, delete: 0 });

    const after = await exportConfigV1(db.pool, tenant.tenantId);
    expect(after.config.resources.host).toEqual({
      ...before.config.resources.host,
      apiVersion: "2027-01",
    });
    expect(after.config.resources.host).toMatchObject({
      shopDomain: "demo-merchant.myshopify.com",
      scopes: ["read_orders", "read_products", "write_orders"],
      secret_slot_ref: { $secretRef: "doppler:archway-convert/dev:SHOPIFY_TOKEN" },
      webhook_secret_slot_ref: { $secretRef: "doppler:archway-convert/dev:WEBHOOK_HMAC" },
    });
    expect(after.config.resources.rulesets).toEqual(before.config.resources.rulesets);
  });

  it("conflicts when an idempotency key is reused with an omitted vs explicit-null secret_slot_ref", async () => {
    seq += 1;
    const shopId = `55600${seq}`;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
    const profile = makeSampleProfile();
    const { secretSlotRef: _dropped, ...host } = profile.host;
    profile.host = { ...host, shopId, shopDomain: `demo-merchant-${shopId}.myshopify.com` };
    await applyProfile(db.pool, tenant.tenantId, profile, { expectedVersion: 0, actor });
    const before = await exportConfigV1(db.pool, tenant.tenantId);
    expect(before.config.resources.host.secret_slot_ref).toBeNull();

    const patch = (hostPatch: Record<string, unknown>) => ({
      schema: "archway.convert.config.v1",
      schema_version: "1",
      resources: { host: { adapter: "shopify", deployment: "shopify", shopId, ...hostPatch } },
    });
    const explicitNull = patch({ secret_slot_ref: null });
    const omitted = patch({});
    const explicitPlan = await diffConfigV1(db.pool, tenant.tenantId, explicitNull, {});
    const omittedPlan = await diffConfigV1(db.pool, tenant.tenantId, omitted, {});
    // Same plan either way (the ref is already unset), so only field presence tells the requests apart.
    expect(omittedPlan.plan_hash).toBe(explicitPlan.plan_hash);
    expect(explicitPlan.specified_host_fields).toContain("secret_slot_ref");
    expect(omittedPlan.specified_host_fields).not.toContain("secret_slot_ref");

    const options = {
      actor,
      dryRun: false,
      expectedRevision: explicitPlan.base_revision,
      planHash: explicitPlan.plan_hash,
      idempotencyKey: "secret-ref-presence-1",
    };
    const first = await applyConfigV1(db.pool, tenant.tenantId, explicitNull, options);
    expect(first.idempotent_replay).toBe(false);
    const replay = await applyConfigV1(db.pool, tenant.tenantId, explicitNull, options);
    expect(replay.idempotent_replay).toBe(true);
    await expect(applyConfigV1(db.pool, tenant.tenantId, omitted, options)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
      status: 409,
    });

    const hashes = await db.pool.query<{ request_hash: string }>(
      `select request_hash from convert.config_apply_receipts where workspace_id = $1`,
      [tenant.tenantId],
    );
    expect(hashes.rows).toHaveLength(1);
  });

  it("re-diffs a receipt's effective_desired under prune: true to the same plan, then is in sync", async () => {
    seq += 1;
    const shopId = `55700${seq}`;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
    const profile = makeSampleProfile();
    profile.host = { ...profile.host, shopId, shopDomain: `demo-merchant-${shopId}.myshopify.com` };
    await applyProfile(db.pool, tenant.tenantId, profile, { expectedVersion: 0, actor });
    const before = await exportConfigV1(db.pool, tenant.tenantId);
    expect(before.config.resources.host.apiVersion).toBe("2026-10");

    // A bound secret ref can no longer be cleared, so the host change here is the API version.
    const patch = {
      schema: "archway.convert.config.v1",
      schema_version: "1",
      resources: {
        host: { adapter: "shopify", deployment: "shopify", shopId, apiVersion: "2027-01" },
      },
    };
    const plan = await diffConfigV1(db.pool, tenant.tenantId, patch, {});
    const replan = await diffConfigV1(db.pool, tenant.tenantId, plan.effective_desired, {
      prune: true,
    });
    expect(replan.base_revision).toBe(plan.base_revision);
    expect(replan.desired_revision).toBe(plan.desired_revision);
    expect(replan.operations).toEqual(plan.operations);

    const receipt = await applyConfigV1(db.pool, tenant.tenantId, plan.effective_desired, {
      actor,
      dryRun: false,
      prune: true,
      expectedRevision: replan.base_revision,
      planHash: replan.plan_hash,
    });
    expect(receipt.applied).toBe(true);
    expect(receipt.plan.plan_hash).toBe(replan.plan_hash);
    expect(receipt.revision).toBe(plan.desired_revision);

    const after = await exportConfigV1(db.pool, tenant.tenantId);
    expect(after.config).toEqual(plan.effective_desired);
    expect(after.config.resources.host.apiVersion).toBe("2027-01");
    const check = await diffConfigV1(db.pool, tenant.tenantId, plan.effective_desired, {
      prune: true,
    });
    expect(check.in_sync).toBe(true);
  });

  it("rolls back from the receipt after first binding a shop id, which stays immutable", async () => {
    seq += 1;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:v1-unbound${seq}`,
      host: "shopify",
      deployment: "shopify",
    });
    expect(await shopIdOf(tenant.tenantId)).toBeNull();
    const empty = await exportConfigV1(db.pool, tenant.tenantId);
    expect(empty.config.resources.host.shopId).toBeUndefined();

    const sample = makeSampleProfile();
    const parsed = parseConvertProfile({
      ...sample,
      host: { adapter: "shopify", deployment: "shopify", shopId: "555123" },
      blocks: sample.blocks.filter(
        (b) => !("experimentKey" in b && b.experimentKey) && !("surveyKey" in b && b.surveyKey),
      ),
      surveys: [],
      experiments: [],
      landingPages: [],
    });
    if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
    const desired = toConvertConfigV1(parsed.value);
    expect(desired.resources.rulesets.length).toBeGreaterThan(0);
    expect(desired.resources.blocks.length).toBeGreaterThan(0);
    const receipt = await liveApply(tenant.tenantId, desired, true);
    expect(receipt.applied).toBe(true);
    expect(await shopIdOf(tenant.tenantId)).toBe("555123");

    const snapshot = receipt.rollback_snapshot;
    expect(snapshot.resources.host.shopId).toBe("555123");
    expect(snapshot.resources.rulesets).toEqual([]);
    expect(snapshot.resources.blocks).toEqual([]);
    expect(validateConvertConfigV1(snapshot)).toMatchObject({
      valid: true,
      content_sha256: snapshot.content_sha256,
    });
    // Only the newly immutable binding differs from the true pre-image.
    const { shopId: _bound, ...snapshotHost } = snapshot.resources.host;
    expect({ ...snapshot.resources, host: snapshotHost }).toEqual(empty.config.resources);

    const rollback = await liveApply(tenant.tenantId, snapshot, true);
    expect(rollback.applied).toBe(true);
    const restored = await exportConfigV1(db.pool, tenant.tenantId);
    expect(restored.content_sha256).toBe(snapshot.content_sha256);
    expect(restored.config.resources.rulesets).toEqual([]);
    expect(restored.config.resources.blocks).toEqual([]);
    expect(await shopIdOf(tenant.tenantId)).toBe("555123");

    const { content_sha256: _digest, ...unhashed } = snapshot;
    const crossShop = {
      ...unhashed,
      resources: { ...snapshot.resources, host: { ...snapshot.resources.host, shopId: "999" } },
    };
    await expect(
      diffConfigV1(db.pool, tenant.tenantId, crossShop, { prune: true }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { errors: ["host.shopId cannot be changed after tenant provisioning"] },
    });
    const current = await exportConfigV1(db.pool, tenant.tenantId);
    await expect(
      applyConfigV1(db.pool, tenant.tenantId, crossShop, {
        actor,
        dryRun: false,
        prune: true,
        expectedRevision: current.revision,
        planHash: `sha256:${"0".repeat(64)}`,
      }),
    ).rejects.toBeInstanceOf(ConfigV1Error);
    expect(await shopIdOf(tenant.tenantId)).toBe("555123");
  });

  it("reconciles 1 vs 15 items per domain in O(1) queries with exact text[], experiment timestamp, and deferred slug-swap parity", async () => {
    seq += 1;
    const shopId = `55900${seq}`;
    const tenant = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });

    const countingPool = (counter: { queries: number }) =>
      new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop === "connect") {
            return async (...args: unknown[]) => {
              const client = await (target.connect as (...a: unknown[]) => Promise<object>)(
                ...args,
              );
              return new Proxy(client, {
                get(cTarget, cProp, cReceiver) {
                  if (cProp === "query") {
                    return (...qArgs: unknown[]) => {
                      counter.queries += 1;
                      return (cTarget as { query: (...a: unknown[]) => unknown }).query(...qArgs);
                    };
                  }
                  const value = Reflect.get(cTarget, cProp, cReceiver);
                  return typeof value === "function" ? value.bind(cTarget) : value;
                },
              });
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

    const makeSizedProfile = (count: number, slugOffset = 0) => {
      const base = makeSampleProfile();
      const statuses = ["draft", "running", "paused", "concluded", "archived"] as const;
      return {
        ...base,
        host: {
          ...base.host,
          shopId,
          shopDomain: `scale-merchant-${shopId}.myshopify.com`,
        },
        rulesets: Array.from({ length: count }, (_, i) => ({
          id: `rs_${i}`,
          name: `Ruleset ${i}`,
          version: 1,
          enabled: i % 2 === 0,
          maxResults: 2,
          rules: [
            {
              id: `r_${i}`,
              priority: i + 1,
              match: "all" as const,
              conditions: [{ type: "cart_subtotal" as const, minCents: 1000 + i }],
              action: {
                type: "static_variants" as const,
                variantIds: [`var_${i}`],
              },
            },
          ],
        })),
        blocks: Array.from({ length: count }, (_, i) => ({
          key: `blk_${i}`,
          surface: "checkout" as const,
          slot: `slot_${i}`,
          blockType: "callout_banner" as const,
          displayOrder: i,
          enabled: true,
          title: `Banner ${i}`,
          body: `Body ${i}`,
          tone: "info" as const,
        })),
        promoPlacements: Array.from({ length: count }, (_, i) => ({
          key: `promo_${i}`,
          kind: "promo_bar" as const,
          enabled: i % 2 === 0,
          messages: [`Promo message ${i}`],
          freeShippingThresholdCents: 1000 * (i + 1),
        })),
        surveys: Array.from({ length: count }, (_, i) => ({
          key: `srv_${i}`,
          slot: "thank_you_after_details",
          prompt: `Survey prompt ${i}?`,
          questionType: "multi_response" as const,
          options: [
            { key: "opt_a", label: "Option A" },
            { key: "opt_b", label: "Option B" },
          ],
          randomizeOptions: i % 2 === 0,
          allowOther: true,
          ...(i % 2 === 0 ? { otherLabel: `Other ${i}` } : {}),
          skipReturningCustomers: true,
          metafieldNamespace: "archway_convert",
          metafieldKey: `survey_key_${i}`,
          enabled: true,
          // Mix empty arrays and populated arrays (including tags with commas/quotes) to prove PG18 text[] safety.
          excludeOrderTags: i % 2 === 0 ? [] : [`tag_${i}`, "vip,special", `quote"tag_${i}`],
          targetProductIds: i % 3 === 0 ? [] : [`prod_${i}`, `prod_extra_${i}`],
          targetCountries: i % 2 === 0 ? [] : ["US", "CA"],
          ...(i % 2 === 0 ? {} : { maxSelections: 2 }),
          ...(i % 2 === 0
            ? {}
            : { incentive: { couponCode: `CODE${i}`, label: "Save 10%", autoApply: true } }),
        })),
        experiments: Array.from({ length: count }, (_, i) => {
          const status = statuses[i % statuses.length]!;
          return {
            key: `exp_${i}`,
            name: `Experiment ${i}`,
            surface: "landing_page" as const,
            slot: `lp_slot_${i}`,
            status,
            variants: [
              { variantKey: "control", weight: 50, isHoldout: true },
              { variantKey: "treat", weight: 50, isHoldout: false },
            ],
            ...(status === "concluded" ? { winnerVariantKey: "treat" } : {}),
          };
        }),
        landingPages: Array.from({ length: count }, (_, i) => ({
          key: `lp_${i}`,
          slug: `slug-${(i + slugOffset) % count}`,
          title: `Landing Page ${i}`,
          cmsDocumentRef: `cms://documents/lp-${i}`,
          rulesetKey: `rs_${i}`,
          offerBindings: [],
          targeting: {},
          enabled: true,
        })),
      };
    };

    const count1 = { queries: 0 };
    const applied1 = await applyProfile(
      countingPool(count1),
      tenant.tenantId,
      makeSizedProfile(1),
      {
        expectedVersion: 0,
        actor,
      },
    );
    expect(applied1.applied).toBe(true);

    const revBefore = (
      await db.pool.query<{ rev: string }>(
        "select snapshot_revision::text as rev from convert.tenants where workspace_id = $1",
        [tenant.tenantId],
      )
    ).rows[0]!.rev;

    const count15 = { queries: 0 };
    const profile15 = makeSizedProfile(15, 0);
    const applied15 = await applyProfile(countingPool(count15), tenant.tenantId, profile15, {
      expectedVersion: applied1.version,
      actor,
    });
    expect(applied15.applied).toBe(true);

    // Strictly O(1): 15 items across all 6 domains uses the exact same statement count as 1 item per domain!
    expect(count15.queries).toBe(count1.queries);

    // Snapshot revision trigger fired on the batched upserts.
    const revAfter = (
      await db.pool.query<{ rev: string }>(
        "select snapshot_revision::text as rev from convert.tenants where workspace_id = $1",
        [tenant.tenantId],
      )
    ).rows[0]!.rev;
    expect(revAfter).not.toBe(revBefore);

    // Round-trip export matches every field, including empty vs populated text[] arrays and nullable incentive_json.
    const exported15 = await exportProfile(db.pool, tenant.tenantId);
    expect(exported15.digest).toBe(applied15.digest);
    expect(exported15.profile.rulesets).toHaveLength(15);
    expect(exported15.profile.blocks).toHaveLength(15);
    expect(exported15.profile.promoPlacements).toHaveLength(15);
    expect(exported15.profile.surveys).toHaveLength(15);
    expect(exported15.profile.experiments).toHaveLength(15);
    expect(exported15.profile.landingPages).toHaveLength(15);

    const surveyDbRows = await withTenantTransaction(db.pool, tenant.tenantId, (client) =>
      client.query<{
        key: string;
        exclude_order_tags: string[];
        target_product_ids: string[];
        target_countries: string[];
        incentive_is_null: boolean;
      }>(
        `select key, exclude_order_tags, target_product_ids, target_countries,
                (incentive_json is null) as incentive_is_null
         from convert.survey_questions
         where key in ('srv_0', 'srv_1')
         order by key`,
      ),
    );
    expect(surveyDbRows.rows).toEqual([
      {
        key: "srv_0",
        exclude_order_tags: [],
        target_product_ids: [],
        target_countries: [],
        incentive_is_null: true,
      },
      {
        key: "srv_1",
        exclude_order_tags: ['quote"tag_1', "tag_1", "vip,special"],
        target_product_ids: ["prod_1", "prod_extra_1"],
        target_countries: ["CA", "US"],
        incentive_is_null: false,
      },
    ]);

    // Check experiments started_at / ended_at CASE semantics across status transitions, plus 15-way circular slug swap!
    const expTimestampsBefore = await withTenantTransaction(db.pool, tenant.tenantId, (client) =>
      client.query<{ key: string; started: boolean; ended: boolean }>(
        `select key, (started_at is not null) as started, (ended_at is not null) as ended
         from convert.experiments
         where key in ('exp_0', 'exp_1', 'exp_2', 'exp_3', 'exp_4')
         order by key`,
      ),
    );
    expect(expTimestampsBefore.rows).toEqual([
      { key: "exp_0", started: false, ended: false }, // draft
      { key: "exp_1", started: true, ended: false }, // running
      { key: "exp_2", started: false, ended: false }, // paused
      { key: "exp_3", started: false, ended: true }, // concluded
      { key: "exp_4", started: false, ended: true }, // archived
    ]);

    // Rotate all 15 landing page slugs (15-way circular deferred unique swap) AND reopen exp_3 -> running + start exp_0 -> running!
    const rotated = makeSizedProfile(15, 1);
    rotated.experiments[0] = { ...rotated.experiments[0]!, status: "running" };
    rotated.experiments[3] = {
      key: "exp_3",
      name: "Experiment 3",
      surface: "landing_page",
      slot: "lp_slot_3",
      status: "running",
      variants: [
        { variantKey: "control", weight: 50, isHoldout: true },
        { variantKey: "treat", weight: 50, isHoldout: false },
      ],
    };
    const countRotated = { queries: 0 };
    const appliedRotated = await applyProfile(
      countingPool(countRotated),
      tenant.tenantId,
      rotated,
      {
        expectedVersion: applied15.version,
        actor,
      },
    );
    expect(appliedRotated.applied).toBe(true);
    expect(countRotated.queries).toBe(count1.queries);

    const expTimestampsAfter = await withTenantTransaction(db.pool, tenant.tenantId, (client) =>
      client.query<{ key: string; started: boolean; ended: boolean }>(
        `select key, (started_at is not null) as started, (ended_at is not null) as ended
         from convert.experiments
         where key in ('exp_0', 'exp_3')
         order by key`,
      ),
    );
    expect(expTimestampsAfter.rows).toEqual([
      { key: "exp_0", started: true, ended: false }, // draft -> running sets started_at
      { key: "exp_3", started: true, ended: false }, // concluded -> running sets started_at and clears ended_at
    ]);

    const exportedRotated = await exportProfile(db.pool, tenant.tenantId);
    expect(exportedRotated.profile.landingPages.find((p) => p.key === "lp_0")?.slug).toBe("slug-1");
    expect(exportedRotated.profile.landingPages.find((p) => p.key === "lp_14")?.slug).toBe(
      "slug-0",
    );

    // Re-applying the exported profile is a no-op.
    const noOp = await applyProfile(db.pool, tenant.tenantId, exportedRotated.profile, {
      expectedVersion: exportedRotated.version,
      expectedDigest: exportedRotated.digest,
      actor,
    });
    expect(noOp).toMatchObject({ applied: false, noOp: true, version: exportedRotated.version });
  });
});
