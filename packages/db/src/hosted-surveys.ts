import type { DbClient } from "./rls.ts";

/** What a hosted survey link is answering, recorded when its single-use token is claimed. */
export interface HostedSurveyClaimMeta {
  readonly surveyKey: string;
  readonly orderId?: string | undefined;
}

/**
 * Reserves the link's single-use token. True only for the caller that inserted the row: a token already claimed or
 * stored answers false. Run inside the tenant's own transaction (`withTenantTransaction`), so FORCE RLS scopes it.
 */
export async function claimHostedSurveySubmission(
  client: DbClient,
  tenantId: string,
  jti: string,
  meta: HostedSurveyClaimMeta,
): Promise<boolean> {
  const res = await client.query(
    `insert into convert.hosted_survey_submissions (tenant_id, token_jti, survey_key, order_id, status)
     values ($1, $2, $3, $4, 'claimed')
     on conflict (tenant_id, token_jti) do nothing`,
    [tenantId, jti, meta.surveyKey, meta.orderId ?? null],
  );
  return res.rowCount === 1;
}

/** Stores the answer on a claimed token. Throws unless exactly one claimed row moved to `stored`. */
export async function storeHostedSurveyAnswer(
  client: DbClient,
  tenantId: string,
  jti: string,
  answer: Readonly<Record<string, unknown>>,
): Promise<void> {
  const res = await client.query(
    `update convert.hosted_survey_submissions
        set status = 'stored', answer_json = $3::jsonb, updated_at = now()
      where tenant_id = $1 and token_jti = $2 and status = 'claimed'`,
    [tenantId, jti, JSON.stringify(answer)],
  );
  if (res.rowCount !== 1) throw new Error("Hosted survey submission is not claimed");
}

/** Gives back a claim whose answer was never stored. A stored answer is never deleted. Returns whether one went. */
export async function releaseHostedSurveySubmission(
  client: DbClient,
  tenantId: string,
  jti: string,
): Promise<boolean> {
  const res = await client.query(
    `delete from convert.hosted_survey_submissions
      where tenant_id = $1 and token_jti = $2 and status = 'claimed'`,
    [tenantId, jti],
  );
  return res.rowCount === 1;
}
