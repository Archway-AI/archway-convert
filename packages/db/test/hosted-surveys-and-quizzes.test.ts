import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claimHostedSurveySubmission,
  provisionTenant,
  releaseHostedSurveySubmission,
  storeHostedSurveyAnswer,
  withTenantTransaction,
} from "../src/index.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

const TABLES = ["hosted_survey_submissions", "quizzes"] as const;

describe("PG18 migration 0017 (hosted survey submissions and quizzes)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  const tenant = async () =>
    (
      await provisionTenant(db.pool, {
        tenantKey: `shop:shopify:shopify:${randomUUID()}`,
        host: "shopify",
        deployment: "shopify",
      })
    ).tenantId;

  const count = (scope: string, tenantId: string, jti: string) =>
    withTenantTransaction(db.pool, scope, async (client) => {
      const res = await client.query<{ status: string }>(
        "select status from convert.hosted_survey_submissions where workspace_id = $1 and token_jti = $2",
        [tenantId, jti],
      );
      return res.rows.map((row) => row.status);
    });

  for (const table of TABLES) {
    it(`gives convert.${table} FORCE RLS, one strict tenant policy and least-privilege grants`, async () => {
      const rls = await db.pool.query(
        `select relrowsecurity, relforcerowsecurity from pg_class where oid = 'convert.${table}'::regclass`,
      );
      expect(rls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
      const policy = await db.pool.query<{ policyname: string; qual: string; with_check: string }>(
        "select policyname, qual, with_check from pg_policies where schemaname = 'convert' and tablename = $1",
        [table],
      );
      expect(policy.rows).toHaveLength(1);
      expect(policy.rows[0]?.policyname).toBe("tenant_isolation");
      expect(policy.rows[0]?.qual).toContain("archway_tenant_id()");
      expect(policy.rows[0]?.with_check).toContain("archway_tenant_id()");
      for (const [privilege, expected] of [
        ["SELECT", true],
        ["INSERT", true],
        ["UPDATE", true],
        ["DELETE", true],
        ["TRUNCATE", false],
        ["REFERENCES", false],
        ["TRIGGER", false],
      ] as const) {
        const granted = await db.pool.query<{ ok: boolean }>(
          `select has_table_privilege('convert_app', 'convert.${table}', $1) as ok`,
          [privilege],
        );
        expect(granted.rows, `${table} ${privilege}`).toEqual([{ ok: expected }]);
      }
    });
  }

  it("claims once, stores once and never releases a stored answer", async () => {
    const a = await tenant();
    const jti = randomUUID();
    const tx = <T>(fn: Parameters<typeof withTenantTransaction<T>>[2]) =>
      withTenantTransaction(db.pool, a, fn);
    expect(await tx((c) => claimHostedSurveySubmission(c, a, jti, { surveyKey: "srv" }))).toBe(
      true,
    );
    expect(await tx((c) => claimHostedSurveySubmission(c, a, jti, { surveyKey: "srv" }))).toBe(
      false,
    );
    await tx((c) => storeHostedSurveyAnswer(c, a, jti, { selectedOptionKeys: ["x"] }));
    await expect(
      tx((c) => storeHostedSurveyAnswer(c, a, jti, { selectedOptionKeys: ["y"] })),
    ).rejects.toThrow("not claimed");
    expect(await tx((c) => releaseHostedSurveySubmission(c, a, jti))).toBe(false);
    expect(await count(a, a, jti)).toEqual(["stored"]);
  });

  it("enforces the status/answer pairing and bounded keys", async () => {
    const a = await tenant();
    const insert = (values: string) =>
      withTenantTransaction(db.pool, a, (client) =>
        client.query(
          `insert into convert.hosted_survey_submissions
             (workspace_id, token_jti, survey_key, order_id, status, answer_json) values ${values}`,
          [a],
        ),
      );
    for (const values of [
      `($1, 'j1', 'srv', null, 'stored', null)`,
      `($1, 'j2', 'srv', null, 'claimed', '{}'::jsonb)`,
      `($1, 'j3', 'srv', null, 'stored', '[]'::jsonb)`,
      `($1, 'j4', 'srv', null, 'done', null)`,
      `($1, '', 'srv', null, 'claimed', null)`,
      `($1, '${"j".repeat(129)}', 'srv', null, 'claimed', null)`,
      `($1, 'j5', '', null, 'claimed', null)`,
      `($1, 'j6', 'srv', '', 'claimed', null)`,
    ]) {
      await expect(insert(values), values).rejects.toMatchObject({ code: "23514" });
    }
    await insert(`($1, 'ok', 'srv', '1001', 'stored', '{"selectedOptionKeys": []}'::jsonb)`);
  });

  it("isolates tenants: another tenant cannot read, overwrite, release or forge a submission", async () => {
    const a = await tenant();
    const b = await tenant();
    const jti = randomUUID();
    await withTenantTransaction(db.pool, a, (c) =>
      claimHostedSurveySubmission(c, a, jti, { surveyKey: "srv" }),
    );
    expect(await count(b, a, jti)).toEqual([]);
    await expect(
      withTenantTransaction(db.pool, b, (c) => storeHostedSurveyAnswer(c, a, jti, { x: 1 })),
    ).rejects.toThrow("not claimed");
    expect(
      await withTenantTransaction(db.pool, b, (c) => releaseHostedSurveySubmission(c, a, jti)),
    ).toBe(false);
    await expect(
      withTenantTransaction(db.pool, b, (c) =>
        claimHostedSurveySubmission(c, a, randomUUID(), { surveyKey: "srv" }),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenantTransaction(db.pool, b, (c) =>
        c.query(
          "insert into convert.quizzes (workspace_id, key, definition_json) values ($1, 'q', '{}')",
          [a],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await count(a, a, jti)).toEqual(["claimed"]);
  });

  it("erases a customer's hosted survey answers through redact_customer_orders, and nothing else", async () => {
    const a = await tenant();
    const b = await tenant();
    const seed = (tenantId: string, jti: string, orderId: string | null) =>
      withTenantTransaction(db.pool, tenantId, async (c) => {
        await claimHostedSurveySubmission(c, tenantId, jti, {
          surveyKey: "srv",
          orderId: orderId ?? undefined,
        });
        await storeHostedSurveyAnswer(c, tenantId, jti, { selectedOptionKeys: ["x"] });
      });
    await seed(a, "erase", "7001");
    await seed(a, "keep-order", "7002");
    await seed(a, "keep-no-order", null);
    await seed(b, "other-tenant", "7001");

    const deleted = await withTenantTransaction(db.pool, a, async (c) => {
      const res = await c.query<{ n: number }>(
        "select convert.redact_customer_orders($1, array['7001']) as n",
        [a],
      );
      return res.rows[0]!.n;
    });
    expect(deleted).toBe(1);
    expect(await count(a, a, "erase")).toEqual([]);
    expect(await count(a, a, "keep-order")).toEqual(["stored"]);
    expect(await count(a, a, "keep-no-order")).toEqual(["stored"]);
    expect(await count(b, b, "other-tenant")).toEqual(["stored"]);
  });
});
