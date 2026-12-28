import {
  sanitizeSurveyFreeText,
  scanForSecretsOrPii,
  SurveyIncentiveSchema,
  type ProfileSurvey,
} from "@archwayai/convert-config";
import { OTHER_OPTION_KEY } from "@archwayai/convert-config/survey-delivery";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  createConvertEvent,
  type ConvertHostPort,
  type MetafieldWriteOutcome,
} from "@archwayai/convert-host";
import { Hono, type Context } from "hono";
import type pg from "pg";
import { z } from "zod";
import {
  CommerceSurveyClarifySchema,
  CommerceSurveySubmitSchema,
  parseDecimalMoneyToMinorUnits,
  SurveyOrderSchema,
  SurveySubmitSchema,
  zodIssues,
  type SurveySubmitRequest,
} from "../contract.ts";
import { parseJsonBody } from "../json.ts";
import type { ApiDeps } from "../app.ts";
import type { CommerceSignedEnv, SignedEnv } from "../signature.ts";
import { verifySessionOrder, type SessionOrderCheck } from "../order-verification.ts";

export interface SurveyDeps {
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
  readonly checkTenantRateLimit?: ApiDeps["checkTenantRateLimit"];
  readonly telemetry?: ApiDeps["telemetry"];
  readonly now?: ApiDeps["now"];
}

const SESSION_ORDER_TIMEOUT_MS = 3_000;

type SurveyOrder = z.output<typeof SurveyOrderSchema>;
const ImpressionSchema = SurveyOrderSchema.extend({
  surface: z.enum(["thank_you", "order_status"]).default("thank_you"),
  slot: SurveySubmitSchema.shape.surveyKey.default("thank_you_after_details"),
});
const ClarifySchema = SurveyOrderSchema.extend({
  selectedOptionKey: SurveySubmitSchema.shape.selectedOptionKey,
  freeText: SurveySubmitSchema.shape.otherText,
}).refine((req) => req.selectedOptionKey !== undefined || req.freeText !== undefined);
type FollowUp = NonNullable<ProfileSurvey["followUpQuestions"]>[number];

function publicQuestion(question: FollowUp | undefined) {
  if (!question) return undefined;
  const { parentOptionKey, prompt, options, allowFreeText = true } = question;
  return { parentOptionKey, prompt, options, allowFreeText };
}

async function isActive(client: DbClient, tenantId: string) {
  const tenant = await client.query<{ status: string }>(
    "select status from convert.tenants where workspace_id = $1",
    [tenantId],
  );
  return tenant.rows[0]?.status === "active";
}

export async function recordImpression(client: DbClient, req: z.output<typeof ImpressionSchema>) {
  const result = await client.query<{ recorded: boolean }>(
    `with question as (
      select workspace_id, survey_id, key from convert.survey_questions
      where workspace_id = $1 and key = $2 and enabled
    ), inserted as (
      insert into convert.survey_impressions (workspace_id,survey_id,survey_key,order_id,surface,slot)
      select workspace_id,survey_id,key,$3,$4,$5 from question
      on conflict (workspace_id,survey_key,order_id) do nothing returning 1
    )
    select exists(select 1 from inserted) as recorded from question`,
    [req.tenantId, req.surveyKey, req.orderId, req.surface, req.slot],
  );
  if (!result.rows[0]) return "survey_not_found";
  return result.rows[0].recorded ? "recorded" : "already_recorded";
}

export async function recordImpressionsBatch(
  client: DbClient,
  tenantId: string,
  orderId: string,
  items: ReadonlyArray<{
    readonly surveyKey: string;
    readonly slot: string;
    readonly surface: "thank_you" | "order_status";
  }>,
): Promise<void> {
  if (items.length === 0) return;
  await client.query(
    `insert into convert.survey_impressions (workspace_id, survey_id, survey_key, order_id, surface, slot)
     select q.workspace_id, q.survey_id, q.key, $2, x.surface, x.slot
     from unnest($3::text[], $4::text[], $5::text[]) as x(survey_key, surface, slot)
     join convert.survey_questions q
       on q.workspace_id = $1 and q.key = x.survey_key and q.enabled
     on conflict (workspace_id, survey_key, order_id) do nothing`,
    [
      tenantId,
      orderId,
      items.map((item) => item.surveyKey),
      items.map((item) => item.surface),
      items.map((item) => item.slot),
    ],
  );
}

const ascii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface OrderImpressionItem {
  readonly orderId: string;
  readonly surveyKey: string;
  readonly slot: string;
  readonly surface: "thank_you" | "order_status";
}

/**
 * `recordImpressionsBatch` across many orders in one statement. Items are merged per (survey, order) and inserted in
 * that ASCII order, so concurrent batches lock impression keys in one order.
 */
export async function recordImpressionsMultiOrderBatch(
  client: DbClient,
  tenantId: string,
  items: ReadonlyArray<OrderImpressionItem>,
): Promise<void> {
  const unique = new Map<string, OrderImpressionItem>();
  for (const item of items) {
    const key = `${item.surveyKey}\0${item.orderId}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  if (unique.size === 0) return;
  const rows = [...unique.values()].toSorted(
    (a, b) => ascii(a.surveyKey, b.surveyKey) || ascii(a.orderId, b.orderId),
  );
  await client.query(
    `insert into convert.survey_impressions (workspace_id, survey_id, survey_key, order_id, surface, slot)
     select q.workspace_id, q.survey_id, q.key, x.order_id, x.surface, x.slot
     from unnest($2::text[], $3::text[], $4::text[], $5::text[]) with ordinality
       as x(survey_key, order_id, surface, slot, ord)
     join convert.survey_questions q
       on q.workspace_id = $1 and q.key = x.survey_key and q.enabled
     order by x.ord
     on conflict (workspace_id, survey_key, order_id) do nothing`,
    [
      tenantId,
      rows.map((item) => item.surveyKey),
      rows.map((item) => item.orderId),
      rows.map((item) => item.surface),
      rows.map((item) => item.slot),
    ],
  );
}

/**
 * Metafield delivery state of one stored answer. `pending` is claimed by an in-flight write; `pending_approval` waits
 * on a Commerce approver. Resubmission retries only `failed`. The backfill can recover stale `pending` claims.
 */
type MetafieldStatus = "pending" | "pending_approval" | "written" | "failed";

function publicIncentive(value: unknown): ProfileSurvey["incentive"] {
  const parsed = SurveyIncentiveSchema.safeParse(value);
  return parsed.success && scanForSecretsOrPii(parsed.data).length === 0 ? parsed.data : undefined;
}

interface StoredResponse {
  readonly question_enabled: boolean | null;
  readonly same_survey: boolean;
  readonly incentive_json: unknown;
  readonly follow_up_json: FollowUp[] | null;
  readonly follow_up_option_key: string | null;
  readonly follow_up_text: string | null;
  readonly follow_up_submitted_at: Date | null;
  readonly follow_up_metafield_status: MetafieldStatus | "skipped" | null;
  readonly follow_up_approval_request_id: string | null;
  readonly metafield_namespace: string | null;
  readonly metafield_key: string | null;
  readonly selected_option_key: string;
  readonly selected_option_keys: string[];
  readonly metafield_status: MetafieldStatus;
  readonly approval_request_id: string | null;
}

interface MetafieldTarget {
  readonly namespace: string;
  readonly key: string;
  readonly value: string;
}

type Claim =
  | { readonly kind: "tenant_inactive" }
  | { readonly kind: "survey_not_found" }
  | { readonly kind: "invalid_option" }
  | {
      readonly kind: "settled";
      readonly incentive: ProfileSurvey["incentive"];
      readonly followUp?: FollowUp | undefined;
      readonly metafield: MetafieldStatus;
      readonly approvalRequestId: string | null;
    }
  | {
      readonly kind: "write";
      readonly incentive: ProfileSurvey["incentive"];
      readonly followUp?: FollowUp | undefined;
      readonly claimedAt: string | null;
      readonly alreadySubmitted: boolean;
      readonly target: MetafieldTarget;
      /** Set only on the first answer for the order: the one that emits `survey_submitted`. */
      readonly otherProvided?: boolean | undefined;
    };

const sanitizeOtherText = sanitizeSurveyFreeText;

function matchingFollowUp(
  questions: readonly FollowUp[] | null | undefined,
  selectedKey: string | undefined,
  selectedKeys: readonly string[] | undefined,
): FollowUp | undefined {
  if (!questions?.length) return undefined;
  const keys = selectedKeys?.length ? selectedKeys : selectedKey ? [selectedKey] : [];
  if (!keys.length) return undefined;
  return questions.find((q) => keys.includes(q.parentOptionKey));
}

async function lockStoredResponse(
  client: DbClient,
  req: SurveyOrder,
): Promise<StoredResponse | undefined> {
  const res = await client.query<StoredResponse>(
    `select r.selected_option_key, r.selected_option_keys, r.metafield_status, r.approval_request_id,
            r.follow_up_option_key, r.follow_up_text, r.follow_up_submitted_at,
            r.follow_up_metafield_status, r.follow_up_approval_request_id,
            q.enabled as question_enabled,
            (r.survey_id is not null and q.survey_id is not null and r.survey_id = q.survey_id) as same_survey,
            q.incentive_json, q.follow_up_json, q.metafield_namespace, q.metafield_key
     from convert.survey_responses r
     left join convert.survey_questions q on q.workspace_id = r.workspace_id and q.key = r.survey_key
     where r.workspace_id = $1 and r.survey_key = $2 and r.order_id = $3
     for update of r`,
    [req.tenantId, req.surveyKey, req.orderId],
  );
  return res.rows[0];
}

/** A stored answer is re-sent only after a failed write, even if its question has since been disabled. */
async function resubmission(
  client: DbClient,
  req: SurveySubmitRequest,
  stored: StoredResponse,
): Promise<Claim> {
  const activeSameSurvey = stored.question_enabled === true && stored.same_survey === true;
  const incentive = activeSameSurvey ? publicIncentive(stored.incentive_json) : undefined;
  const followUp =
    activeSameSurvey && stored.follow_up_submitted_at === null
      ? matchingFollowUp(
          stored.follow_up_json,
          stored.selected_option_key,
          stored.selected_option_keys,
        )
      : undefined;
  if (
    !stored.same_survey ||
    stored.metafield_status !== "failed" ||
    !stored.metafield_namespace ||
    !stored.metafield_key
  ) {
    return {
      kind: "settled",
      incentive,
      followUp,
      metafield: stored.metafield_status,
      approvalRequestId: stored.approval_request_id,
    };
  }
  const retry = await client.query<{ claimed_at: string }>(
    `update convert.survey_responses set metafield_status = 'pending', metafield_claimed_at = now()
     where workspace_id = $1 and survey_key = $2 and order_id = $3
     returning metafield_claimed_at::text as claimed_at`,
    [req.tenantId, req.surveyKey, req.orderId],
  );
  return {
    kind: "write",
    claimedAt: retry.rows[0]!.claimed_at,
    incentive,
    alreadySubmitted: true,
    followUp,
    target: {
      namespace: stored.metafield_namespace,
      key: stored.metafield_key,
      value: stored.selected_option_key,
    },
  };
}

interface SurveyQuestion {
  incentive_json: unknown;
  survey_id: string;
  question_type: NonNullable<ProfileSurvey["questionType"]>;
  max_selections: number | null;
  follow_up_json: FollowUp[];
  options_json: Array<{ key: string }>;
  allow_other: boolean;
  metafield_namespace: string;
  metafield_key: string;
}

// The legacy required key is also the public event and metafield value, including retries.
// Keep typed answers in their own columns. Never send free text, dates or attribution data.
function answerKey(survey: SurveyQuestion, req: SurveySubmitRequest): string | undefined {
  const keys = req.selectedOptionKeys ?? (req.selectedOptionKey ? [req.selectedOptionKey] : []);
  const other = survey.allow_other && keys.includes(OTHER_OPTION_KEY);
  if (req.otherText !== undefined && !other) return undefined;
  if (
    keys.some(
      (key) =>
        !(other && key === OTHER_OPTION_KEY) &&
        !survey.options_json.some((option) => option.key === key),
    )
  )
    return undefined;
  switch (survey.question_type) {
    case "single_choice":
      return req.selectedOptionKey;
    case "multi_response":
      return req.selectedOptionKeys &&
        (survey.max_selections === null || req.selectedOptionKeys.length <= survey.max_selections)
        ? "multi_response"
        : undefined;
    case "nps":
      return req.npsScore !== undefined ? "nps" : undefined;
    case "open_ended":
      return req.freeText !== undefined ? "open_ended" : undefined;
    case "date":
      return req.dateAnswer !== undefined ? "date" : undefined;
  }
}

/**
 * Stores the first answer for an order, or locks the stored one, and claims the metafield write when one is owed.
 * The claim commits before the host call, so a concurrent double submit sees `pending` and never sends twice.
 */
async function claimSubmission(deps: SurveyDeps, req: SurveySubmitRequest): Promise<Claim> {
  return withTenantTransaction(deps.pool, req.tenantId, async (client) => {
    if (!(await isActive(client, req.tenantId))) {
      return { kind: "tenant_inactive" };
    }

    const stored = await lockStoredResponse(client, req);
    if (stored) {
      return resubmission(client, req, stored);
    }

    const surveyRes = await client.query<SurveyQuestion>(
      `select survey_id::text, incentive_json, question_type, max_selections, follow_up_json, options_json, allow_other, metafield_namespace, metafield_key
       from convert.survey_questions where workspace_id = $1 and key = $2 and enabled`,
      [req.tenantId, req.surveyKey],
    );
    const survey = surveyRes.rows[0];
    if (!survey) {
      return { kind: "survey_not_found" };
    }
    const key = answerKey(survey, req);
    if (key === undefined) return { kind: "invalid_option" };

    const otherText = sanitizeOtherText(req.freeText ?? req.otherText);
    const inserted = await client.query<{ claimed_at: string }>(
      `insert into convert.survey_responses
         (workspace_id, survey_id, survey_key, order_id, selected_option_key, other_text, metafield_status, metafield_claimed_at,
          selected_option_keys, nps_score, date_answer, response_position, submit_delta_ms,
          attributed_revenue_cents, currency_code, utm_source, utm_campaign, coupon_code)
       values ($1, $2, $3, $4, $5, $6, 'pending', now(), $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       on conflict (workspace_id, survey_key, order_id) do nothing
       returning metafield_claimed_at::text as claimed_at`,
      [
        req.tenantId,
        survey.survey_id,
        req.surveyKey,
        req.orderId,
        key,
        otherText,
        req.selectedOptionKeys ?? [],
        req.npsScore,
        req.dateAnswer,
        req.responsePosition,
        req.submitDeltaMs,
        req.orderSubtotalCents,
        req.currencyCode,
        sanitizeOtherText(req.utmSource),
        sanitizeOtherText(req.utmCampaign),
        sanitizeOtherText(req.couponCode),
      ],
    );
    if (inserted.rowCount !== 1) {
      // A concurrent submit stored the order first; its answer wins and its state decides.
      const winner = await lockStoredResponse(client, req);
      if (!winner) {
        throw new Error("survey response vanished inside its own transaction");
      }
      return resubmission(client, req, winner);
    }
    return {
      kind: "write",
      claimedAt: inserted.rows[0]!.claimed_at,
      incentive: publicIncentive(survey.incentive_json),
      alreadySubmitted: false,
      followUp: matchingFollowUp(
        survey.follow_up_json,
        req.selectedOptionKey,
        req.selectedOptionKeys,
      ),
      target: {
        namespace: survey.metafield_namespace,
        key: survey.metafield_key,
        value: key,
      },
      otherProvided: otherText !== null,
    };
  });
}

async function recordOutcome(
  deps: SurveyDeps,
  req: SurveySubmitRequest,
  outcome: MetafieldWriteOutcome,
  claimedAt: string | null,
): Promise<number> {
  return withTenantTransaction(deps.pool, req.tenantId, async (client) => {
    const res = await client.query(
      `update convert.survey_responses set
         metafield_status = $4,
         metafield_claimed_at = null,
         approval_request_id = $5,
         metafield_written_at = case when $4 = 'written' then now() else metafield_written_at end
       where workspace_id = $1 and survey_key = $2 and order_id = $3 and metafield_status = 'pending'
         and metafield_claimed_at is not distinct from $6::timestamptz`,
      [
        req.tenantId,
        req.surveyKey,
        req.orderId,
        outcome.status,
        outcome.status === "pending_approval" ? (outcome.requestId ?? null) : null,
        claimedAt,
      ],
    );
    return res.rowCount ?? 0;
  });
}

/**
 * Persists a delivery outcome with one retry; a persistent failure is counted (no PII) instead of swallowed.
 * `persist` resolves to the updated row count: zero means another worker superseded or cleared the lease.
 */
async function persistOutcome(deps: SurveyDeps, persist: () => Promise<number>): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const rows = await persist();
      if (rows === 0) {
        deps.telemetry?.recordFailOpen({
          component: "host_port",
          reason: "survey_outcome_lease_lost",
        });
      }
      return;
    } catch {
      // Retried once, then reported below.
    }
  }
  deps.telemetry?.recordFailOpen({
    component: "host_port",
    reason: "survey_outcome_persist_failed",
  });
}

function emitSubmitted(
  deps: SurveyDeps,
  req: SurveySubmitRequest,
  optionKey: string,
  otherProvided: boolean,
): void {
  // The answer is committed: an event that fails its own guard, or a sink that fails, never fails the submission.
  try {
    const event = createConvertEvent({
      eventName: "survey_submitted",
      tenantId: req.tenantId,
      properties: {
        surveyKey: req.surveyKey,
        optionKey,
        orderId: req.orderId,
        otherProvided,
      },
    });
    deps.hostPort.emitAnalyticsEvent(event).catch(() => undefined);
  } catch {
    // Dropped.
  }
}

type ClarificationClaim =
  | { kind: "tenant_inactive" | "no_parent_response" | "invalid_option" }
  | {
      kind: "already_recorded";
      metafield: MetafieldStatus | "skipped";
      approvalRequestId: string | null;
    }
  | {
      kind: "recorded" | "retry";
      target: MetafieldTarget | null;
      claimedAt: string | null;
    };

function singleLineMetafieldValue(raw: string | null): string | null {
  if (raw === null) return null;
  const collapsed = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .trim();
  return collapsed.length > 0 ? collapsed : null;
}

async function claimClarification(
  deps: SurveyDeps,
  req: z.output<typeof ClarifySchema>,
): Promise<ClarificationClaim> {
  return withTenantTransaction(deps.pool, req.tenantId, async (client) => {
    if (!(await isActive(client, req.tenantId))) return { kind: "tenant_inactive" };
    const stored = await lockStoredResponse(client, req);
    if (!stored) return { kind: "no_parent_response" };
    const question = matchingFollowUp(
      stored.follow_up_json,
      stored.selected_option_key,
      stored.selected_option_keys,
    );
    const liveSurvey = stored.same_survey === true && stored.question_enabled === true;
    if (stored.follow_up_submitted_at !== null) {
      if (
        liveSurvey &&
        stored.follow_up_metafield_status === "failed" &&
        question?.metafieldKey &&
        question.metafieldKey !== stored.metafield_key &&
        stored.metafield_namespace
      ) {
        const value = singleLineMetafieldValue(
          stored.follow_up_option_key ??
            (stored.follow_up_text === null ? null : sanitizeOtherText(stored.follow_up_text)),
        );
        if (value) {
          const retry = await client.query<{ claimed_at: string }>(
            `update convert.survey_responses
             set follow_up_metafield_status = 'pending', follow_up_metafield_claimed_at = now()
             where workspace_id = $1 and survey_key = $2 and order_id = $3
             returning follow_up_metafield_claimed_at::text as claimed_at`,
            [req.tenantId, req.surveyKey, req.orderId],
          );
          return {
            kind: "retry",
            target: { namespace: stored.metafield_namespace, key: question.metafieldKey, value },
            claimedAt: retry.rows[0]!.claimed_at,
          };
        }
      }
      return {
        kind: "already_recorded",
        metafield: stored.follow_up_metafield_status ?? "skipped",
        approvalRequestId: stored.follow_up_approval_request_id,
      };
    }
    if (
      !liveSurvey ||
      !question ||
      (req.freeText !== undefined && question.allowFreeText === false) ||
      (req.selectedOptionKey !== undefined &&
        !question.options?.some((option) => option.key === req.selectedOptionKey))
    ) {
      return { kind: "invalid_option" };
    }
    const text = sanitizeOtherText(req.freeText);
    const value = singleLineMetafieldValue(req.selectedOptionKey ?? text);
    const target =
      question.metafieldKey &&
      question.metafieldKey !== stored.metafield_key &&
      stored.metafield_namespace &&
      value
        ? { namespace: stored.metafield_namespace, key: question.metafieldKey, value }
        : null;
    const recorded = await client.query<{ claimed_at: string | null }>(
      `update convert.survey_responses set follow_up_option_key=$4,follow_up_text=$5,
       follow_up_submitted_at=now(), follow_up_metafield_status=$6,
       follow_up_metafield_claimed_at = case when $6 = 'pending' then now() end
       where workspace_id=$1 and survey_key=$2 and order_id=$3
       returning follow_up_metafield_claimed_at::text as claimed_at`,
      [
        req.tenantId,
        req.surveyKey,
        req.orderId,
        req.selectedOptionKey ?? null,
        text,
        target ? "pending" : "skipped",
      ],
    );
    return { kind: "recorded", target, claimedAt: recorded.rows[0]?.claimed_at ?? null };
  });
}

async function writeMetafield(deps: SurveyDeps, req: SurveyOrder, target: MetafieldTarget) {
  return deps.hostPort
    .writeOrderMetafield({
      tenantId: req.tenantId,
      orderId: req.orderId,
      ...target,
      type: "single_line_text_field",
    })
    .catch((): MetafieldWriteOutcome => ({ status: "failed", reason: "network_error" }));
}

type ClarifyRequest = z.output<typeof ClarifySchema>;

/** Shared by the CHECKOUTBLOCKS1 and Commerce routes once each has authenticated the tenant and parsed the body. */
async function handleSurveyClarify(
  c: Context,
  deps: SurveyDeps,
  req: ClarifyRequest,
  verifyOrder?: () => Promise<SessionOrderCheck>,
): Promise<Response> {
  const { tenantId, orderId, surveyKey } = req;
  const limited = deps.checkTenantRateLimit?.(c, "/v1/surveys/*", tenantId);
  if (limited) return limited;
  const verified = await verifyOrder?.();
  if (verified?.ok === false) return c.json({ error: verified.error }, verified.status);
  const claim = await claimClarification(deps, req);
  switch (claim.kind) {
    case "tenant_inactive":
      return c.json({ error: claim.kind }, 403);
    case "no_parent_response":
      return c.json({ error: claim.kind }, 404);
    case "invalid_option":
      return c.json({ error: claim.kind }, 400);
    case "already_recorded":
      return c.json(
        {
          status: claim.kind,
          orderId,
          surveyKey,
          metafield: claim.metafield,
          ...(claim.approvalRequestId !== null
            ? { approvalRequestId: claim.approvalRequestId }
            : {}),
        },
        200,
      );
    case "recorded":
    case "retry": {
      const status = claim.kind === "retry" ? "already_recorded" : "recorded";
      if (!claim.target) return c.json({ status, orderId, surveyKey, metafield: "skipped" }, 200);
      const outcome = await writeMetafield(deps, req, claim.target);
      const approvalRequestId =
        outcome.status === "pending_approval" ? (outcome.requestId ?? null) : null;
      await persistOutcome(deps, () =>
        withTenantTransaction(deps.pool, tenantId, async (client) => {
          const res = await client.query(
            `update convert.survey_responses set
               follow_up_metafield_status = $4,
               follow_up_approval_request_id = $5,
               follow_up_metafield_claimed_at = null,
               follow_up_metafield_written_at =
                 case when $4 = 'written' then now() else follow_up_metafield_written_at end
             where workspace_id = $1 and survey_key = $2 and order_id = $3
               and follow_up_metafield_status = 'pending'
               and follow_up_metafield_claimed_at is not distinct from $6::timestamptz`,
            [tenantId, surveyKey, orderId, outcome.status, approvalRequestId, claim.claimedAt],
          );
          return res.rowCount ?? 0;
        }),
      );
      return c.json(
        {
          status,
          orderId,
          surveyKey,
          metafield: outcome.status,
          ...(approvalRequestId !== null ? { approvalRequestId } : {}),
        },
        200,
      );
    }
  }
}

/** Shared by the CHECKOUTBLOCKS1 and Commerce routes once each has authenticated the tenant and parsed the body. */
async function handleSurveySubmit(
  c: Context,
  deps: SurveyDeps,
  caller: SurveySubmitRequest,
  verifyOrder?: () => Promise<SessionOrderCheck>,
): Promise<Response> {
  const limited = deps.checkTenantRateLimit?.(c, "/v1/surveys/*", caller.tenantId);
  if (limited) return limited;
  let req = caller;
  if (verifyOrder !== undefined) {
    const verified = await verifyOrder();
    if (!verified.ok) return c.json({ error: verified.error }, verified.status);
    const { orderSubtotalCents: _untrusted, ...rest } = caller;
    req = verified.subtotal
      ? {
          ...rest,
          orderSubtotalCents: verified.subtotal.cents,
          currencyCode: verified.subtotal.currencyCode,
        }
      : rest;
  }
  const claim = await claimSubmission(deps, req);
  switch (claim.kind) {
    case "tenant_inactive":
      return c.json({ error: "tenant_inactive" }, 403);
    case "survey_not_found":
      return c.json({ error: "survey_not_found" }, 404);
    case "invalid_option":
      return c.json({ error: "invalid_option" }, 400);
    case "settled":
      return c.json(
        {
          status: "recorded",
          alreadySubmitted: true,
          metafield: claim.metafield,
          followUp: publicQuestion(claim.followUp),
          ...(claim.incentive ? { incentive: claim.incentive } : {}),
          ...(claim.approvalRequestId !== null
            ? { approvalRequestId: claim.approvalRequestId }
            : {}),
        },
        200,
      );
    case "write":
      break;
  }

  const outcome = await writeMetafield(deps, req, claim.target);
  await persistOutcome(deps, () => recordOutcome(deps, req, outcome, claim.claimedAt));

  if (claim.otherProvided !== undefined) {
    emitSubmitted(deps, req, claim.target.value, claim.otherProvided);
  }
  return c.json(
    {
      status: "recorded",
      alreadySubmitted: claim.alreadySubmitted,
      metafield: outcome.status,
      followUp: publicQuestion(claim.followUp),
      ...(claim.incentive ? { incentive: claim.incentive } : {}),
      ...(outcome.status === "pending_approval" && outcome.requestId !== undefined
        ? { approvalRequestId: outcome.requestId }
        : {}),
    },
    200,
  );
}

export function surveyRoutes(deps: SurveyDeps): Hono<SignedEnv> {
  const app = new Hono<SignedEnv>();
  /**
   * A Shopify checkout session proves the shop, not the order: its `orderId` is re-read from the host before any
   * write. HMAC callers are trusted servers and are not re-checked.
   */
  const sessionOrder = (c: Context<SignedEnv>, order: SurveyOrder) =>
    c.get("authKind") === "shopify_session"
      ? () =>
          verifySessionOrder(deps, {
            tenantId: order.tenantId,
            orderId: order.orderId,
            customerId: c.get("shopifySessionSub"),
            timeoutMs: SESSION_ORDER_TIMEOUT_MS,
          })
      : undefined;
  app.post("/impression", async (c) => {
    const body = parseJsonBody(c.var.rawBody);
    const parsed = ImpressionSchema.safeParse(body.ok ? body.value : undefined);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const req = parsed.data;
    const limited = deps.checkTenantRateLimit?.(c, "/v1/surveys/*", req.tenantId);
    if (limited) return limited;
    const verified = await sessionOrder(c, req)?.();
    if (verified?.ok === false) return c.json({ error: verified.error }, verified.status);
    const result = await withTenantTransaction(deps.pool, req.tenantId, async (client) => {
      if (!(await isActive(client, req.tenantId))) return "tenant_inactive";
      return recordImpression(client, req);
    });
    if (result === "tenant_inactive") return c.json({ error: result }, 403);
    if (result === "survey_not_found") return c.json({ error: result }, 404);
    return c.json({ status: result }, 200);
  });

  app.post("/clarify", async (c) => {
    const body = parseJsonBody(c.var.rawBody);
    const parsed = ClarifySchema.safeParse(body.ok ? body.value : undefined);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    return handleSurveyClarify(c, deps, parsed.data, sessionOrder(c, parsed.data));
  });

  app.post("/submit", async (c) => {
    const body = parseJsonBody(c.var.rawBody);
    const parsed = SurveySubmitSchema.safeParse(body.ok ? body.value : undefined);
    if (!body.ok || !parsed.success) {
      return c.json(
        {
          error: "invalid_request",
          issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      );
    }
    return handleSurveySubmit(c, deps, parsed.data, sessionOrder(c, parsed.data));
  });
  return app;
}

/** True when the parsed body names the org and client the Commerce signature verified. */
function commerceTenantMatches(
  c: Context<CommerceSignedEnv>,
  req: { readonly orgId: string; readonly clientId: string },
): boolean {
  return (
    req.orgId === c.var.orgId &&
    req.clientId === c.var.clientId &&
    (c.var.customResolvedTenant || req.orgId === c.var.tenantId)
  );
}

/**
 * CHECKOUTBLOCKS1B survey writes for Archway Commerce Thank-You pages. The tenant is the one the Commerce signature
 * resolved, never a body field; the answer then follows exactly the CHECKOUTBLOCKS1 submit and clarify paths.
 */
export function commerceSurveyRoutes(deps: SurveyDeps): Hono<CommerceSignedEnv> {
  const app = new Hono<CommerceSignedEnv>();
  app.post("/commerce-submit", async (c) => {
    const body = c.var.parsedBody ?? parseJsonBody(c.var.rawBody);
    const parsed = CommerceSurveySubmitSchema.safeParse(body.ok ? body.value : undefined);
    if (!body.ok || !parsed.success) {
      return c.json(
        {
          error: "invalid_request",
          issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      );
    }
    const { orgId: _org, clientId: _client, subtotal, ...answer } = parsed.data;
    if (!commerceTenantMatches(c, parsed.data)) return c.json({ error: "tenant_mismatch" }, 403);
    let orderSubtotalCents: number | undefined;
    if (subtotal !== undefined) {
      // The schema requires currencyCode whenever subtotal is present.
      orderSubtotalCents = parseDecimalMoneyToMinorUnits(subtotal, answer.currencyCode!);
      if (orderSubtotalCents === undefined) {
        return c.json(
          { error: "invalid_request", issues: ["subtotal: invalid decimal amount"] },
          400,
        );
      }
    }
    return handleSurveySubmit(c, deps, {
      ...answer,
      tenantId: c.var.tenantId,
      ...(orderSubtotalCents !== undefined ? { orderSubtotalCents } : {}),
    });
  });
  app.post("/commerce-clarify", async (c) => {
    const body = c.var.parsedBody ?? parseJsonBody(c.var.rawBody);
    const parsed = CommerceSurveyClarifySchema.safeParse(body.ok ? body.value : undefined);
    if (!body.ok || !parsed.success) {
      return c.json(
        {
          error: "invalid_request",
          issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      );
    }
    const { orgId: _org, clientId: _client, ...clarification } = parsed.data;
    if (!commerceTenantMatches(c, parsed.data)) return c.json({ error: "tenant_mismatch" }, 403);
    return handleSurveyClarify(c, deps, { ...clarification, tenantId: c.var.tenantId });
  });
  return app;
}
