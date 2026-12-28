import { applyProfile, exportProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makeSampleProfile } from "../../../packages/config/test/support/fixtures.ts";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";
let h: Harness;
let tenantId: string;
let other: string;
const promotion = "experiments/promote-winner";
const sample = "analytics/sample-size";
const winner = { experimentKey: "exp_ty_monetize", winnerVariantKey: "upsell_v1" };
const post = (path: string, body: object, auth = true) =>
  h.app.request("/v1/" + path, {
    method: "POST",
    headers: auth ? { authorization: "Bearer " + ADMIN_TOKEN.reveal() } : {},
    body: JSON.stringify({ tenantId, ...body }),
  });
beforeAll(async () => {
  h = await createHarness({
    resolveAdminSession: (token) =>
      token === ADMIN_TOKEN.reveal() ? { actor: "operator", allowedTenantIds: [tenantId] } : null,
  });
  tenantId = await h.provisionTenant("shop", false);
  other = await h.provisionTenant("second", false);
});
afterAll(async () => {
  await h.db.drop();
});
it("scopes both writes and planning to the admin tenant", async () => {
  for (const [path, body] of [
    [sample, { baselineRate: 0.1, mdeRelative: 0.2 }],
    [promotion, winner],
  ] as const) {
    expect((await post(path, body, false)).status).toBe(401);
    expect((await post(path, { ...body, tenantId: other })).status).toBe(403);
  }
  expect(
    await (await post(sample, { baselineRate: 0.1, mdeAbsolute: 0.02, dailyTraffic: 1000 })).json(),
  ).toMatchObject({ totalExposures: 7682, estimatedDays: 8 });
  expect(
    (await post(sample, { baselineRate: 0.1, mdeRelative: 0.2, mdeAbsolute: 0.02 })).status,
  ).toBe(400);
  expect((await post(sample, { baselineRate: 0.1, mdeRelative: 0.2, power: 0.5 })).status).toBe(
    400,
  );
  expect(
    (
      await post(sample, {
        baselineRate: 0.1,
        mdeAbsolute: 0.02,
        controlWeight: 25,
        treatmentWeight: 75,
      })
    ).status,
  ).toBe(200);
});
it("blocks promotion when guardrails are omitted (safe defaults apply) and enforces expectedVersion", async () => {
  const profile = makeSampleProfile();
  const initial = await applyProfile(h.db.pool, tenantId, profile, { actor: "setup", force: true });
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,slot,converted_at)
       values ($1,'exp_ty_monetize','control','c1','thank_you_after_details',now()),
              ($1,'exp_ty_monetize','upsell_v1','t1','thank_you_after_details',null)`,
      [tenantId],
    );
  });
  expect((await post(promotion, winner)).status).toBe(409);
  expect(
    (await post(promotion, { ...winner, expectedVersion: initial.version + 99, force: true }))
      .status,
  ).toBe(409);
});
it.each([true, false])(
  "checks live probability and concludes exactly once (force %s)",
  async (force) => {
    const profile = makeSampleProfile();
    const initial = await applyProfile(
      h.db.pool,
      tenantId,
      {
        ...profile,
        experiments: profile.experiments.map((e) => ({
          ...e,
          guardrails: {
            minExposuresPerArm: 1,
            minConversionsPerArm: 0,
            minWinProbability: force ? 1 : 0.9,
          },
        })),
      },
      { actor: "setup", force: true },
    );
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,slot,converted_at)
 select $1,'exp_ty_monetize',case when n=1 then 'control' else 'upsell_v1' end,$2||n,'thank_you_after_details',case when n>1 then now() end from generate_series(1,5) n`,
        [tenantId, String(force)],
      );
    });
    expect(
      (await post(promotion, { ...winner, winnerVariantKey: "unknown", force: true })).status,
    ).toBe(400);
    if (force) {
      const pending = await post(promotion, winner);
      expect(pending.status).toBe(409);
      expect(await pending.json()).toMatchObject({
        guardrailReasons: ["below_min_win_probability"],
      });
    }
    const attempts = await Promise.all([
      post(promotion, { ...winner, force }),
      post(promotion, { ...winner, force }),
    ]);
    expect(attempts.map((r) => r.status).toSorted()).toEqual([200, 409]);
    const current = await exportProfile(h.db.pool, tenantId);
    expect(current.version).toBe(initial.version + 1);
    expect(current.profile.experiments[0]).toMatchObject({
      status: "concluded",
      winnerVariantKey: winner.winnerVariantKey,
    });
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const { rows } = await client.query(
        "select actor,profile_digest,summary_json from convert.config_audit_log where workspace_id=$1 and to_version=$2",
        [tenantId, current.version],
      );
      expect(rows).toMatchObject([
        { actor: "operator", profile_digest: current.digest, summary_json: { force, ...winner } },
      ]);
    });
  },
);
