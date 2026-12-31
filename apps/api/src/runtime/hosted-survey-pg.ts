import { scanForSecretsOrPii, SurveySchema, type ProfileSurvey } from "@archwayai/convert-config";
import {
  claimHostedSurveySubmission,
  commitHostedSurveySubmission,
  isValidUuid,
  releaseHostedSurveySubmission,
  storeHostedSurveyAnswer,
  withTenantTransaction,
} from "@archwayai/convert-db";
import type pg from "pg";
import type { HostedSurveyAnswer, HostedSurveyDeps } from "../routes/hosted-surveys.ts";

export interface PgHostedSurveyDepsOptions {
  readonly pool: pg.Pool;
  /** Signs and verifies hosted survey links; at least 32 bytes. */
  readonly signingKey: string;
  readonly onZpdEmit?: HostedSurveyDeps["onZpdEmit"];
  readonly onError?: HostedSurveyDeps["onError"];
  readonly now?: HostedSurveyDeps["now"];
}

interface SurveyRow {
  readonly key: string;
  readonly slot: string;
  readonly prompt: string;
  readonly question_type: string;
  readonly options_json: unknown;
  readonly max_selections: number | null;
  readonly randomize_options: boolean;
  readonly allow_other: boolean;
  readonly other_label: string | null;
  readonly skip_returning_customers: boolean;
  readonly metafield_namespace: string;
  readonly metafield_key: string;
  readonly exclude_order_tags: string[];
  readonly target_product_ids: string[];
  readonly target_countries: string[];
  readonly follow_up_json: unknown;
  readonly incentive_json: unknown;
  readonly enabled: boolean;
}

/** The published survey as the profile declared it, or `undefined` when the stored row no longer validates. */
function toProfileSurvey(row: SurveyRow): ProfileSurvey | undefined {
  const followUps = Array.isArray(row.follow_up_json) ? row.follow_up_json : [];
  const parsed = SurveySchema.safeParse({
    key: row.key,
    slot: row.slot,
    prompt: row.prompt,
    questionType: row.question_type,
    options: row.options_json,
    ...(row.max_selections === null ? {} : { maxSelections: row.max_selections }),
    randomizeOptions: row.randomize_options,
    allowOther: row.allow_other,
    ...(row.other_label === null ? {} : { otherLabel: row.other_label }),
    skipReturningCustomers: row.skip_returning_customers,
    metafieldNamespace: row.metafield_namespace,
    metafieldKey: row.metafield_key,
    excludeOrderTags: row.exclude_order_tags,
    targetProductIds: row.target_product_ids,
    targetCountries: row.target_countries,
    ...(followUps.length === 0 ? {} : { followUpQuestions: followUps }),
    ...(row.incentive_json === null ? {} : { incentive: row.incentive_json }),
    enabled: row.enabled,
  });
  return parsed.success && scanForSecretsOrPii(parsed.data).length === 0 ? parsed.data : undefined;
}

/** The answer as stored: never the token itself, only what the shopper chose and which link it answered. */
function answerJson(answer: HostedSurveyAnswer): Record<string, unknown> {
  return {
    channel: answer.claims.channel,
    ...(answer.claims.reviewId === undefined ? {} : { reviewId: answer.claims.reviewId }),
    selectedOptionKeys: answer.selectedOptionKeys,
    ...(answer.npsScore === undefined ? {} : { npsScore: answer.npsScore }),
    ...(answer.date === undefined ? {} : { date: answer.date }),
    freeText: answer.freeText,
    ...(answer.followUpOptionKey === undefined
      ? {}
      : { followUpOptionKey: answer.followUpOptionKey }),
    followUpFreeText: answer.followUpFreeText,
  };
}

/**
 * `HostedSurveyDeps` on PostgreSQL 18: the single-use ledger and the answers live in
 * `convert.hosted_survey_submissions`, and surveys come from the tenant's published `convert.survey_questions`, every
 * statement inside the tenant's own FORCE RLS transaction. An inactive tenant has no hosted surveys. Submissions go
 * through `commitSubmission`, which spends the token and stores the answer in one insert, so a failure never strands
 * a `claimed` row; the claim/store/release primitives stay for callers that still use the two-step ledger.
 */
export function createPgHostedSurveyDeps(options: PgHostedSurveyDepsOptions): HostedSurveyDeps {
  const { pool } = options;
  return {
    signingKey: options.signingKey,
    ...(options.onZpdEmit ? { onZpdEmit: options.onZpdEmit } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
    ...(options.now ? { now: options.now } : {}),
    async loadSurvey(tenantId, surveyKey) {
      if (!isValidUuid(tenantId)) return undefined;
      return withTenantTransaction(
        pool,
        tenantId,
        async (client) => {
          const tenant = await client.query<{ status: string }>(
            "select status from convert.tenants where workspace_id = $1",
            [tenantId],
          );
          if (tenant.rows[0]?.status !== "active") return undefined;
          const survey = await client.query<SurveyRow>(
            `select key, slot, prompt, question_type, options_json, max_selections, randomize_options, allow_other,
                    other_label, skip_returning_customers, metafield_namespace, metafield_key, exclude_order_tags,
                    target_product_ids, target_countries, follow_up_json, incentive_json, enabled
               from convert.survey_questions
              where workspace_id = $1 and key = $2 and enabled`,
            [tenantId, surveyKey],
          );
          const row = survey.rows[0];
          return row === undefined ? undefined : toProfileSurvey(row);
        },
        { readOnly: true, isolationLevel: "repeatable read" },
      );
    },
    async claimSubmission(tenantId, jti, _expMs, meta) {
      if (!isValidUuid(tenantId)) return false;
      return withTenantTransaction(pool, tenantId, (client) =>
        claimHostedSurveySubmission(client, tenantId, jti, meta),
      );
    },
    async storeAnswer(answer) {
      const { tenantId, jti } = answer.claims;
      await withTenantTransaction(pool, tenantId, (client) =>
        storeHostedSurveyAnswer(client, tenantId, jti, answerJson(answer)),
      );
    },
    async commitSubmission(answer) {
      const { tenantId, jti, surveyKey, orderId } = answer.claims;
      if (!isValidUuid(tenantId)) throw new Error("Hosted survey tenant id is not a UUID");
      return withTenantTransaction(pool, tenantId, (client) =>
        commitHostedSurveySubmission(client, {
          tenantId,
          jti,
          surveyKey,
          orderId,
          answer: answerJson(answer),
        }),
      );
    },
    async releaseSubmission(tenantId, jti) {
      if (!isValidUuid(tenantId)) return false;
      return withTenantTransaction(pool, tenantId, (client) =>
        releaseHostedSurveySubmission(client, tenantId, jti),
      );
    },
  };
}
