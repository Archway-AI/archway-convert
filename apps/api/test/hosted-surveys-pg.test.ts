import { randomUUID } from "node:crypto";
import { applyProfile } from "@archwayai/convert-config";
import { commitHostedSurveySubmission, withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, type ApiDeps } from "../src/app.ts";
import { mintHostedSurveyToken, type HostedSurveyDeps } from "../src/routes/hosted-surveys.ts";
import {
  bootConvertApiServer,
  createPgHostedSurveyDeps,
  createPgQuizDeps,
  parseRuntimeEnv,
} from "../src/runtime/index.ts";
import {
  createSignedStorefrontSessionResolver,
  signStorefrontSessionToken,
} from "../src/storefront-auth.ts";
import {
  adminSessions,
  createHarness,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  loadPilotProfile,
  type Harness,
} from "./support/harness.ts";

const SIGNING_KEY = "hosted-survey-signing-key-" + randomUUID();
const SESSION_SECRET = new Secret("storefront-session-secret-" + randomUUID());
const SURVEY = "srv_post_purchase_attribution";
const QUIZ_KEY = "gift-finder";
const quiz = {
  key: QUIZ_KEY,
  title: "Find a gift",
  rulesetKey: "rs_cart_gift_wrap",
  maxRecommendations: 3,
  steps: ["who", "occasion", "style"].map((key, i, keys) => ({
    key,
    type: "single_choice",
    prompt: `Question ${key}?`,
    ...(i + 1 < keys.length ? { nextStepKey: keys[i + 1] } : {}),
    options: [
      { key: "a", label: "A", tags: [`${key}:a`] },
      { key: "b", label: "B", tags: [`${key}:b`] },
    ],
  })),
};
const context = {
  cart: {
    currencyCode: "USD",
    subtotalCents: 100,
    lines: [{ lineId: "a", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 100 }],
  },
};

interface SubmissionRow {
  status: string;
  survey_key: string;
  order_id: string | null;
  answer_json: Record<string, unknown> | null;
}

describe("hosted surveys and quizzes on PostgreSQL 18 under convert_app RLS", () => {
  let h: Harness;
  let tenantA: string;
  let tenantB: string;
  let deps: HostedSurveyDeps;
  let failNextStore = false;
  let failNextCommit = false;

  const appWith = (extra: Partial<ApiDeps>): Hono =>
    createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      providerSecret: PROVIDER_SECRET,
      resolveAdminSession: adminSessions,
      rateLimits: false,
      ...extra,
    });
  let app: Hono;
  let twoStepApp: Hono;

  const token = (tenantId: string, orderId: string = randomUUID(), jti?: string) =>
    mintHostedSurveyToken(SIGNING_KEY, {
      tenantId,
      surveyKey: SURVEY,
      channel: "hosted_link",
      orderId,
      exp: Math.floor(Date.now() / 1000) + 600,
      ...(jti === undefined ? {} : { jti }),
    });
  const jtiOf = (t: string) =>
    (JSON.parse(Buffer.from(t.split(".")[0]!, "base64url").toString()) as { jti: string }).jti;
  const submit = async (t: string, selectedOptionKey = "instagram", via: Hono = app) =>
    via.request(`/v1/surveys/hosted/${SURVEY}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: t, selectedOptionKey }),
    });
  const rowAs = async (scope: string, owner: string, jti: string) =>
    withTenantTransaction(h.db.pool, scope, async (client) => {
      const res = await client.query<SubmissionRow>(
        `select status, survey_key, order_id, answer_json from convert.hosted_survey_submissions
          where workspace_id = $1 and token_jti = $2`,
        [owner, jti],
      );
      return res.rows[0];
    });

  beforeAll(async () => {
    h = await createHarness();
    tenantA = await h.provisionTenant("97101", true);
    tenantB = await h.provisionTenant("97102", true);
    const pg = createPgHostedSurveyDeps({ pool: h.db.pool, signingKey: SIGNING_KEY });
    deps = pg;
    app = appWith({
      hostedSurveyDeps: {
        ...pg,
        async commitSubmission(answer) {
          if (failNextCommit) {
            failNextCommit = false;
            // The insert runs, then the transaction rolls back: no release step exists or runs.
            await withTenantTransaction(h.db.pool, answer.claims.tenantId, async (client) => {
              await commitHostedSurveySubmission(client, {
                tenantId: answer.claims.tenantId,
                jti: answer.claims.jti,
                surveyKey: answer.claims.surveyKey,
                orderId: answer.claims.orderId,
                answer: { selectedOptionKeys: answer.selectedOptionKeys },
              });
              throw new Error("simulated failure after insert");
            });
          }
          return pg.commitSubmission!(answer);
        },
        async releaseSubmission() {
          throw new Error("the atomic path must never release");
        },
      },
      resolveStorefrontSession: createSignedStorefrontSessionResolver({ secret: SESSION_SECRET }),
      quizDeps: createPgQuizDeps({ pool: h.db.pool }),
    });
    const { commitSubmission: _atomic, ...twoStep } = pg;
    twoStepApp = appWith({
      hostedSurveyDeps: {
        ...twoStep,
        async storeAnswer(answer) {
          if (failNextStore) {
            failNextStore = false;
            throw new Error("simulated storage outage");
          }
          await pg.storeAnswer(answer);
        },
      },
    });
    await withTenantTransaction(h.db.pool, tenantA, (client) =>
      client.query(
        "insert into convert.quizzes (workspace_id, key, definition_json) values ($1, $2, $3)",
        [tenantA, QUIZ_KEY, JSON.stringify(quiz)],
      ),
    );
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("serves the tenant's published survey, stores one answer and rejects the replay with 409", async () => {
    const orderId = "order-" + randomUUID();
    const t = token(tenantA, orderId);
    const page = await app.request(`/v1/surveys/hosted/${SURVEY}?token=${encodeURIComponent(t)}`);
    expect(page.status).toBe(200);
    expect(await page.json()).toMatchObject({ surveyKey: SURVEY, questionType: "single_choice" });

    const first = await submit(t);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ accepted: true });
    expect(await rowAs(tenantA, tenantA, jtiOf(t))).toEqual({
      status: "stored",
      survey_key: SURVEY,
      order_id: orderId,
      answer_json: expect.objectContaining({
        channel: "hosted_link",
        selectedOptionKeys: ["instagram"],
      }),
    });
    expect(JSON.stringify(await rowAs(tenantA, tenantA, jtiOf(t)))).not.toContain(t);

    const replay = await submit(t, "facebook");
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: "already_submitted" });
    expect((await rowAs(tenantA, tenantA, jtiOf(t)))?.answer_json).toMatchObject({
      selectedOptionKeys: ["instagram"],
    });
  });

  it("commits atomically: a rolled-back write (503) leaves no row, the retry stores, the replay is 409", async () => {
    const t = token(tenantA);
    failNextCommit = true;
    const failed = await submit(t);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "answer_persistence_failed" });
    expect(failNextCommit).toBe(false);
    expect(await rowAs(tenantA, tenantA, jtiOf(t))).toBeUndefined();

    const retry = await submit(t);
    expect(retry.status).toBe(200);
    expect(await rowAs(tenantA, tenantA, jtiOf(t))).toMatchObject({
      status: "stored",
      answer_json: expect.objectContaining({ selectedOptionKeys: ["instagram"] }),
    });

    const replay = await submit(t, "facebook");
    expect(replay.status).toBe(409);
    expect((await rowAs(tenantA, tenantA, jtiOf(t)))?.answer_json).toMatchObject({
      selectedOptionKeys: ["instagram"],
    });
  });

  it("two-step ledger: releases the claim when storage fails (503) so the same link succeeds on retry", async () => {
    const t = token(tenantA);
    failNextStore = true;
    const failed = await submit(t, "instagram", twoStepApp);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "answer_persistence_failed" });
    expect(await rowAs(tenantA, tenantA, jtiOf(t))).toBeUndefined();

    const retry = await submit(t, "instagram", twoStepApp);
    expect(retry.status).toBe(200);
    expect((await rowAs(tenantA, tenantA, jtiOf(t)))?.status).toBe("stored");
    expect((await submit(t, "instagram", twoStepApp)).status).toBe(409);
  });

  it.each(["claimed", "stored"] as const)(
    "rejects a concurrent submit behind a %s row and accepts another tenant's JTI",
    async (status) => {
      const jti = randomUUID();
      const orderA = randomUUID();
      const orderB = randomUUID();
      const tokenA = token(tenantA, orderA, jti);
      const tokenB = token(tenantB, orderB, jti);
      const answerA = { channel: "hosted_link", selectedOptionKeys: ["facebook"] };
      const emitted: string[] = [];
      const current = appWith({
        hostedSurveyDeps: {
          ...deps,
          onZpdEmit(event) {
            emitted.push(event.tenantId);
          },
        },
      });
      const claimant = await h.db.pool.connect();
      let duplicate: Promise<Response> | undefined;
      let independent: Promise<Response> | undefined;
      try {
        await claimant.query("begin; set local role convert_app");
        await claimant.query("select set_config('app.workspace_id', $1, true)", [tenantA]);
        const first = await claimant.query(
          `insert into convert.hosted_survey_submissions
             (workspace_id, token_jti, survey_key, order_id, status, answer_json)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (workspace_id, token_jti) do nothing`,
          [tenantA, jti, SURVEY, orderA, status, status === "stored" ? answerA : null],
        );
        expect(first.rowCount).toBe(1);
        duplicate = submit(tokenA, "instagram", current);
        await expect
          .poll(
            async () => {
              const wait = await claimant.query(
                `select pid from pg_locks
               where locktype = 'advisory' and objsubid = 2 and not granted
                 and pg_backend_pid() = any(pg_blocking_pids(pid))`,
              );
              return wait.rowCount;
            },
            { timeout: 2000 },
          )
          .toBe(1);

        let otherStatus: number | undefined;
        independent = submit(tokenB, "tiktok", current).then((response) => {
          otherStatus = response.status;
          return response;
        });
        await expect.poll(() => otherStatus, { timeout: 2000 }).toBe(200);
        expect(await (await independent).json()).toMatchObject({ accepted: true });
        await claimant.query("commit");

        const replay = await duplicate;
        expect(replay.status).toBe(409);
        expect(await replay.json()).toEqual({ error: "already_submitted" });
        if (status === "claimed") {
          await claimant.query("begin; set local role convert_app");
          await claimant.query("select set_config('app.workspace_id', $1, true)", [tenantA]);
          const stored = await claimant.query(
            `update convert.hosted_survey_submissions
             set status = 'stored', answer_json = $3, updated_at = now()
             where workspace_id = $1 and token_jti = $2 and status = 'claimed'`,
            [tenantA, jti, answerA],
          );
          expect(stored.rowCount).toBe(1);
          await claimant.query("commit");
        }
        expect(await rowAs(tenantA, tenantA, jti)).toEqual({
          status: "stored",
          survey_key: SURVEY,
          order_id: orderA,
          answer_json: answerA,
        });
        expect(await rowAs(tenantB, tenantB, jti)).toMatchObject({
          status: "stored",
          order_id: orderB,
          answer_json: { selectedOptionKeys: ["tiktok"] },
        });
        expect(await rowAs(tenantB, tenantA, jti)).toBeUndefined();
        expect(emitted).toEqual([tenantB]);
      } finally {
        await claimant.query("rollback").finally(() => claimant.release());
        await Promise.allSettled([duplicate, independent]);
      }
    },
  );

  it("never releases a stored answer, and only stores onto a claimed row", async () => {
    const t = token(tenantA);
    expect((await submit(t)).status).toBe(200);
    const jti = jtiOf(t);
    expect(await deps.releaseSubmission(tenantA, jti)).toBe(false);
    expect((await rowAs(tenantA, tenantA, jti))?.status).toBe("stored");

    expect(await deps.claimSubmission(tenantA, "fresh-" + jti, 0, { surveyKey: SURVEY })).toBe(
      true,
    );
    expect(await deps.releaseSubmission(tenantA, "fresh-" + jti)).toBe(true);
    await expect(
      deps.storeAnswer({
        claims: {
          tenantId: tenantA,
          surveyKey: SURVEY,
          channel: "hosted_link",
          jti: "never-claimed-" + jti,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        selectedOptionKeys: ["instagram"],
        freeText: null,
        followUpFreeText: null,
      }),
    ).rejects.toThrow();
  });

  it("keeps tenant A's submissions invisible and immutable to tenant B", async () => {
    const t = token(tenantA);
    expect((await submit(t)).status).toBe(200);
    const jti = jtiOf(t);

    expect(await rowAs(tenantB, tenantA, jti)).toBeUndefined();
    await withTenantTransaction(h.db.pool, tenantB, async (client) => {
      const all = await client.query(
        "select 1 from convert.hosted_survey_submissions where workspace_id <> $1",
        [tenantB],
      );
      expect(all.rowCount).toBe(0);
      const updated = await client.query(
        `update convert.hosted_survey_submissions set answer_json = '{"x":1}'
          where workspace_id = $1 and token_jti = $2`,
        [tenantA, jti],
      );
      expect(updated.rowCount).toBe(0);
      const deleted = await client.query(
        "delete from convert.hosted_survey_submissions where workspace_id = $1",
        [tenantA],
      );
      expect(deleted.rowCount).toBe(0);
    });
    await expect(
      withTenantTransaction(h.db.pool, tenantB, (client) =>
        client.query(
          `insert into convert.hosted_survey_submissions (workspace_id, token_jti, survey_key, status)
           values ($1, $2, $3, 'claimed')`,
          [tenantA, "forged-" + jti, SURVEY],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // B's own claim on the same jti is its own row; it neither sees nor touches A's answer.
    expect(await deps.claimSubmission(tenantB, jti, 0, { surveyKey: SURVEY })).toBe(true);
    expect(await deps.releaseSubmission(tenantB, jti)).toBe(true);
    expect((await rowAs(tenantA, tenantA, jti))?.status).toBe("stored");
  });

  it("refuses the hosted survey of a paused tenant and an unknown tenant id", async () => {
    const paused = await h.provisionTenant("97103", true);
    await h.db.pool.query("update convert.tenants set status = 'paused' where workspace_id = $1", [
      paused,
    ]);
    expect((await submit(token(paused))).status).toBe(404);
    expect((await submit(token(randomUUID()))).status).toBe(404);
    expect((await submit(token("not-a-uuid"))).status).toBe(404);
  });

  it("serves a tenant's quiz only to that tenant, with its ruleset from the published snapshot", async () => {
    const session = (tenantId: string) =>
      `Bearer ${signStorefrontSessionToken(SESSION_SECRET, { tenantId })}`;
    const get = await app.request(`/v1/quizzes/${QUIZ_KEY}`, {
      headers: { authorization: session(tenantA) },
    });
    expect(get.status).toBe(200);
    const served = (await get.json()) as { key: string; steps: { key: string }[] };
    expect(served.key).toBe(QUIZ_KEY);
    expect(served.steps.map((step) => step.key)).toEqual(["who", "occasion", "style"]);
    expect(JSON.stringify(served)).not.toContain("tags");

    const evaluate = await app.request(`/v1/quizzes/${QUIZ_KEY}/evaluate`, {
      method: "POST",
      headers: { authorization: session(tenantA), "content-type": "application/json" },
      body: JSON.stringify({ answers: {}, context }),
    });
    expect(evaluate.status).toBe(200);
    expect(await evaluate.json()).toMatchObject({ status: "in_progress", quizKey: QUIZ_KEY });

    const other = await app.request(`/v1/quizzes/${QUIZ_KEY}`, {
      headers: { authorization: session(tenantB) },
    });
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: "quiz_not_found" });
  });

  it("hides a quiz whose ruleset is not in the active published profile until a profile publishes it", async () => {
    const tenantC = await h.provisionTenant("97104", true);
    const lateKey = "late-quiz";
    const lateRuleset = "rs_quiz_late";
    await withTenantTransaction(h.db.pool, tenantC, (client) =>
      client.query(
        "insert into convert.quizzes (workspace_id, key, definition_json) values ($1, $2, $3)",
        [tenantC, lateKey, JSON.stringify({ ...quiz, key: lateKey, rulesetKey: lateRuleset })],
      ),
    );
    const auth = {
      authorization: `Bearer ${signStorefrontSessionToken(SESSION_SECRET, { tenantId: tenantC })}`,
    };
    const hidden = await app.request(`/v1/quizzes/${lateKey}`, { headers: auth });
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: "quiz_not_found" });
    const evaluateHidden = await app.request(`/v1/quizzes/${lateKey}/evaluate`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ answers: {}, context }),
    });
    expect(evaluateHidden.status).toBe(404);
    expect(await evaluateHidden.json()).toEqual({ error: "quiz_not_found" });

    const pilot = loadPilotProfile() as { rulesets: { id: string }[] };
    await applyProfile(
      h.db.pool,
      tenantC,
      { ...pilot, rulesets: [...pilot.rulesets, { ...pilot.rulesets[0]!, id: lateRuleset }] },
      { expectedVersion: 1, actor: "test-operator" },
    );
    const served = await app.request(`/v1/quizzes/${lateKey}`, { headers: auth });
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject({ key: lateKey });
    const evaluate = await app.request(`/v1/quizzes/${lateKey}/evaluate`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ answers: {}, context }),
    });
    expect(evaluate.status).toBe(200);
    expect(await evaluate.json()).toMatchObject({ status: "in_progress", quizKey: lateKey });

    // Direct SQL INSERT, UPDATE, and DELETE on convert.quizzes all bump snapshot_revision via trigger 0019.
    const extraKey = "extra-quiz-trigger";
    await withTenantTransaction(h.db.pool, tenantC, (client) =>
      client.query(
        "insert into convert.quizzes (workspace_id, key, definition_json) values ($1, $2, $3)",
        [tenantC, extraKey, JSON.stringify({ ...quiz, key: extraKey, rulesetKey: lateRuleset })],
      ),
    );
    const inserted = await app.request(`/v1/quizzes/${extraKey}`, { headers: auth });
    expect(inserted.status).toBe(200);

    await withTenantTransaction(h.db.pool, tenantC, (client) =>
      client.query(
        "update convert.quizzes set enabled = false where workspace_id = $1 and key = $2",
        [tenantC, lateKey],
      ),
    );
    const disabled = await app.request(`/v1/quizzes/${lateKey}/evaluate`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ answers: {}, context }),
    });
    expect(disabled.status).toBe(404);
    expect(await disabled.json()).toEqual({ error: "quiz_not_found" });

    await withTenantTransaction(h.db.pool, tenantC, (client) =>
      client.query("delete from convert.quizzes where workspace_id = $1 and key = $2", [
        tenantC,
        extraKey,
      ]),
    );
    const deleted = await app.request(`/v1/quizzes/${extraKey}`, { headers: auth });
    expect(deleted.status).toBe(404);

    // Quizzes with secrets or PII are dropped by WorkspaceSnapshot defense-in-depth, matching other workspace rows.
    const secretKey = "secret-quiz";
    await withTenantTransaction(h.db.pool, tenantC, (client) =>
      client.query(
        "insert into convert.quizzes (workspace_id, key, definition_json) values ($1, $2, $3)",
        [
          tenantC,
          secretKey,
          JSON.stringify({
            ...quiz,
            key: secretKey,
            title: "Contact ops@example.com for shpat_0123456789abcdef0123456789abcdef",
            rulesetKey: lateRuleset,
          }),
        ],
      ),
    );
    const filtered = await app.request(`/v1/quizzes/${secretKey}`, { headers: auth });
    expect(filtered.status).toBe(404);
  });
});

describe("runtime gating for hosted surveys and quizzes", () => {
  let h: Harness;
  const base = {
    CONVERT_SUBJECT_HASH_KEY: randomUUID(),
    CONVERT_PROVIDER_SECRET: randomUUID(),
    CONVERT_ADMIN_TOKEN: randomUUID(),
    CONVERT_ADMIN_TENANT_IDS: "all",
    PORT: "0",
  };

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.db.drop();
  });

  const probe = async (env: Record<string, string>) => {
    const { server, close } = await bootConvertApiServer({
      ...base,
      DATABASE_URL: h.db.connectionString,
      ...env,
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const hosted = await fetch(`${url}/v1/surveys/hosted/${SURVEY}?token=x`);
      const quizzes = await fetch(`${url}/v1/quizzes/${QUIZ_KEY}`);
      return { hosted: hosted.status, quizzes: quizzes.status };
    } finally {
      await close();
    }
  };

  it("leaves both unmounted (404) by default", async () => {
    expect(await probe({})).toEqual({ hosted: 404, quizzes: 404 });
    expect(
      await probe({ CONVERT_ENABLE_HOSTED_SURVEYS: "false", CONVERT_ENABLE_QUIZZES: "false" }),
    ).toEqual({ hosted: 404, quizzes: 404 });
  });

  it("mounts each surface only when its flag is true", async () => {
    expect(
      await probe({
        CONVERT_ENABLE_HOSTED_SURVEYS: "true",
        CONVERT_HOSTED_SURVEY_SIGNING_SECRET: SIGNING_KEY,
      }),
    ).toEqual({ hosted: 401, quizzes: 404 });
    expect(
      await probe({
        CONVERT_ENABLE_QUIZZES: "true",
        CONVERT_STOREFRONT_SESSION_SECRET: SESSION_SECRET.reveal(),
      }),
    ).toEqual({ hosted: 404, quizzes: 401 });
  });

  it("fails startup loudly on an incomplete or invalid opt-in", async () => {
    const env = { ...base, DATABASE_URL: h.db.connectionString };
    expect(() => parseRuntimeEnv({ ...env, CONVERT_ENABLE_HOSTED_SURVEYS: "true" })).toThrow(
      "CONVERT_ENABLE_HOSTED_SURVEYS=true requires CONVERT_HOSTED_SURVEY_SIGNING_SECRET",
    );
    await expect(
      bootConvertApiServer({ ...env, CONVERT_ENABLE_HOSTED_SURVEYS: "true" }),
    ).rejects.toThrow("CONVERT_HOSTED_SURVEY_SIGNING_SECRET");
    expect(() => parseRuntimeEnv({ ...env, CONVERT_ENABLE_QUIZZES: "true" })).toThrow(
      "CONVERT_ENABLE_QUIZZES=true requires CONVERT_STOREFRONT_SESSION_SECRET",
    );
    for (const [key, value] of [
      ["CONVERT_ENABLE_HOSTED_SURVEYS", "yes"],
      ["CONVERT_ENABLE_QUIZZES", "1"],
      ["CONVERT_HOSTED_SURVEY_SIGNING_SECRET", "too-short-for-a-link-key"],
    ] as const) {
      expect(() => parseRuntimeEnv({ ...env, [key]: value }), key).toThrow(key);
    }
    expect(
      parseRuntimeEnv({
        ...env,
        CONVERT_ENABLE_HOSTED_SURVEYS: "true",
        CONVERT_HOSTED_SURVEY_SIGNING_SECRET: SIGNING_KEY,
      }),
    ).toMatchObject({ enableHostedSurveys: true, enableQuizzes: false });
  });
});
