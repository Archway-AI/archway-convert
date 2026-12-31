import { applyProfile, exportProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeSampleProfile } from "../../../packages/config/test/support/fixtures.ts";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

let h: Harness;
const winner = { experimentKey: "exp_ty_monetize", winnerVariantKey: "upsell_v1" };

beforeAll(async () => {
  h = await createHarness({
    resolveAdminSession: (token) =>
      token === ADMIN_TOKEN.reveal() ? { actor: "operator", allowedTenantIds: "all" } : null,
  });
});
afterAll(async () => h.db.drop());

async function tenant(
  shop: string,
  guardrails = { minExposuresPerArm: 1, minConversionsPerArm: 0 },
) {
  const tenantId = await h.provisionTenant(shop, false);
  const profile = makeSampleProfile();
  const applied = await applyProfile(
    h.db.pool,
    tenantId,
    {
      ...profile,
      host: { ...profile.host, shopDomain: `parity-${shop}.myshopify.com` },
      experiments: profile.experiments.map((e) => ({ ...e, guardrails })),
    },
    { actor: "setup", force: true },
  );
  return { tenantId, version: applied.version };
}

async function seed(
  tenantId: string,
  variant: string,
  count: number,
  conversions: number,
  batch: string,
) {
  await withTenantTransaction(h.db.pool, tenantId, (client) =>
    client.query(
      `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,is_holdout,subject_token_hash,slot,converted_at)
       select $1,'exp_ty_monetize',$2,$2='control',$2||$3||i,'thank_you_after_details',case when i<=$4 then now() end
       from generate_series(1,$5::int) i`,
      [tenantId, variant, batch, conversions, count],
    ),
  );
}

const promote = (tenantId: string, body: object) =>
  h.app.request("/v1/experiments/promote-winner", {
    method: "POST",
    headers: { authorization: "Bearer " + ADMIN_TOKEN.reveal() },
    body: JSON.stringify({ tenantId, ...body }),
  });

describe("promote-winner HTTP contract over the shared service", () => {
  it("answers 404, 400, and 409 with the established bodies", async () => {
    const { tenantId } = await tenant("promo-a");
    const missing = await promote(tenantId, { ...winner, experimentKey: "absent" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "experiment_not_found" });

    const invalid = await promote(tenantId, { ...winner, winnerVariantKey: "ghost", force: true });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "invalid_winner" });

    const control = await promote(tenantId, { ...winner, winnerVariantKey: "control" });
    expect(control.status).toBe(409);
    expect(await control.json()).toEqual({
      error: "guardrails_pending",
      controlVariantKey: "control",
      guardrailsPassed: false,
    });

    const pending = await promote(tenantId, winner);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({
      error: "guardrails_pending",
      treatmentVariantKey: "upsell_v1",
      guardrailsPassed: false,
    });
  });

  it("reports an SRM warning in the guardrails_pending body", async () => {
    const { tenantId } = await tenant("promo-b", {
      minExposuresPerArm: 1,
      minConversionsPerArm: 0,
    });
    await seed(tenantId, "control", 200, 20, "a");
    await seed(tenantId, "upsell_v1", 200, 140, "a");
    const res = await promote(tenantId, winner);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "guardrails_pending",
      srmWarning: true,
      guardrailReasons: expect.arrayContaining(["srm_detected"]),
    });
  });

  it("force concludes on the control, audits it, and rejects a second promotion", async () => {
    const { tenantId, version } = await tenant("promo-c");
    const stale = await promote(tenantId, { ...winner, force: true, expectedVersion: version + 4 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "conflict", actualVersion: version });

    const forced = await promote(tenantId, {
      experimentKey: winner.experimentKey,
      winnerVariantKey: "control",
      force: true,
      expectedVersion: version,
    });
    expect(forced.status).toBe(200);
    const current = await exportProfile(h.db.pool, tenantId);
    expect(await forced.json()).toEqual({
      experimentKey: winner.experimentKey,
      winnerVariantKey: "control",
      status: "concluded",
      version: version + 1,
      digest: current.digest,
    });
    const rows = await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const audit = await client.query(
        "select actor, summary_json from convert.config_audit_log where to_version = $1",
        [version + 1],
      );
      const experiment = await client.query(
        "select ended_at is not null as ended from convert.experiments where key = $1",
        [winner.experimentKey],
      );
      return { audit: audit.rows, experiment: experiment.rows };
    });
    expect(rows.audit).toMatchObject([
      { actor: "operator", summary_json: { action: "promote_winner", force: true } },
    ]);
    expect(rows.experiment).toEqual([{ ended: true }]);

    const again = await promote(tenantId, { ...winner, winnerVariantKey: "control", force: true });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "inactive_experiment" });
    const different = await promote(tenantId, { ...winner, force: true });
    expect(different.status).toBe(409);
    expect(await different.json()).toEqual({ error: "inactive_experiment" });
  });
});
