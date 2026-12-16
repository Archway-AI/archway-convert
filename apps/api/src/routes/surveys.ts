import { scanForSecretsOrPii } from "@archwayai/convert-config";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  createConvertEvent,
  type ConvertHostPort,
  type MetafieldWriteOutcome,
} from "@archwayai/convert-host";
import { Hono } from "hono";
import type pg from "pg";
import { SurveySubmitSchema, zodIssues, type SurveySubmitRequest } from "../contract.ts";
import { parseJsonBody } from "../json.ts";
import type { SignedEnv } from "../signature.ts";

export interface SurveyDeps {
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
}

export const OTHER_OPTION_KEY = "other";

/**
 * Metafield delivery state of one stored answer. `pending` is claimed by an in-flight write; `pending_approval` waits
 * on a Commerce approver. Neither is ever re-sent: only `failed` retries.
 */
type MetafieldStatus = "pending" | "pending_approval" | "written" | "failed";

interface StoredResponse {
  readonly selected_option_key: string;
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
      readonly metafield: MetafieldStatus;
      readonly approvalRequestId: string | null;
    }
  | {
      readonly kind: "write";
      readonly alreadySubmitted: boolean;
      readonly target: MetafieldTarget;
      /** Set only on the first answer for the order: the one that emits `survey_submitted`. */
      readonly otherProvided?: boolean | undefined;
    };

// A phone number or card number is 7 to 19 digits, possibly split by spaces, dots, dashes, or parentheses.
const DIGIT_RUN_RE = /\+?\(?\d[\d\s().-]*\d/g;
const MIN_PII_DIGITS = 7;

function hasPhoneOrCardNumber(text: string): boolean {
  for (const run of text.match(DIGIT_RUN_RE) ?? []) {
    if (run.replace(/\D/g, "").length >= MIN_PII_DIGITS) {
      return true;
    }
  }
  return false;
}

/** Free text is the customer's own words: keep it unless it carries an email, phone, card number, or secret. */
function sanitizeOtherText(text: string | undefined): string | null {
  if (text === undefined) return null;
  return scanForSecretsOrPii(text).length === 0 && !hasPhoneOrCardNumber(text) ? text : null;
}

async function lockStoredResponse(
  client: DbClient,
  req: SurveySubmitRequest,
): Promise<StoredResponse | undefined> {
  const res = await client.query<StoredResponse>(
    `select selected_option_key, metafield_status, approval_request_id
     from convert.survey_responses where tenant_id = $1 and survey_key = $2 and order_id = $3
     for update`,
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
  if (stored.metafield_status !== "failed") {
    return {
      kind: "settled",
      metafield: stored.metafield_status,
      approvalRequestId: stored.approval_request_id,
    };
  }
  const question = await client.query<{ metafield_namespace: string; metafield_key: string }>(
    `select metafield_namespace, metafield_key from convert.survey_questions
     where tenant_id = $1 and key = $2`,
    [req.tenantId, req.surveyKey],
  );
  const target = question.rows[0];
  if (!target) {
    return { kind: "settled", metafield: "failed", approvalRequestId: null };
  }
  await client.query(
    `update convert.survey_responses set metafield_status = 'pending'
     where tenant_id = $1 and survey_key = $2 and order_id = $3`,
    [req.tenantId, req.surveyKey, req.orderId],
  );
  return {
    kind: "write",
    alreadySubmitted: true,
    target: {
      namespace: target.metafield_namespace,
      key: target.metafield_key,
      value: stored.selected_option_key,
    },
  };
}

/**
 * Stores the first answer for an order, or locks the stored one, and claims the metafield write when one is owed.
 * The claim commits before the host call, so a concurrent double submit sees `pending` and never sends twice.
 */
async function claimSubmission(deps: SurveyDeps, req: SurveySubmitRequest): Promise<Claim> {
  return withTenantTransaction(deps.pool, req.tenantId, async (client) => {
    const tenant = await client.query<{ status: string }>(
      "select status from convert.tenants where tenant_id = $1",
      [req.tenantId],
    );
    if (tenant.rows[0]?.status !== "active") {
      return { kind: "tenant_inactive" };
    }

    const stored = await lockStoredResponse(client, req);
    if (stored) {
      return resubmission(client, req, stored);
    }

    const surveyRes = await client.query<{
      survey_id: string;
      options_json: Array<{ key: string }>;
      allow_other: boolean;
      metafield_namespace: string;
      metafield_key: string;
    }>(
      `select survey_id::text, options_json, allow_other, metafield_namespace, metafield_key
       from convert.survey_questions where tenant_id = $1 and key = $2 and enabled`,
      [req.tenantId, req.surveyKey],
    );
    const survey = surveyRes.rows[0];
    if (!survey) {
      return { kind: "survey_not_found" };
    }
    const listed = survey.options_json.some((option) => option.key === req.selectedOptionKey);
    const freeText = req.selectedOptionKey === OTHER_OPTION_KEY && survey.allow_other;
    if (!(listed || freeText) || (!freeText && req.otherText !== undefined)) {
      return { kind: "invalid_option" };
    }

    const otherText = sanitizeOtherText(req.otherText);
    const inserted = await client.query(
      `insert into convert.survey_responses
         (tenant_id, survey_id, survey_key, order_id, selected_option_key, other_text, metafield_status)
       values ($1, $2, $3, $4, $5, $6, 'pending')
       on conflict (tenant_id, survey_key, order_id) do nothing`,
      [
        req.tenantId,
        survey.survey_id,
        req.surveyKey,
        req.orderId,
        req.selectedOptionKey,
        otherText,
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
      alreadySubmitted: false,
      target: {
        namespace: survey.metafield_namespace,
        key: survey.metafield_key,
        value: req.selectedOptionKey,
      },
      otherProvided: otherText !== null,
    };
  });
}

async function recordOutcome(
  deps: SurveyDeps,
  req: SurveySubmitRequest,
  outcome: MetafieldWriteOutcome,
): Promise<void> {
  await withTenantTransaction(deps.pool, req.tenantId, async (client) => {
    await client.query(
      `update convert.survey_responses set
         metafield_status = $4,
         approval_request_id = $5,
         metafield_written_at = case when $4 = 'written' then now() else metafield_written_at end
       where tenant_id = $1 and survey_key = $2 and order_id = $3 and metafield_status = 'pending'`,
      [
        req.tenantId,
        req.surveyKey,
        req.orderId,
        outcome.status,
        outcome.status === "pending_approval" ? (outcome.requestId ?? null) : null,
      ],
    );
  });
}

function emitSubmitted(deps: SurveyDeps, req: SurveySubmitRequest, otherProvided: boolean): void {
  // The answer is committed: an event that fails its own guard, or a sink that fails, never fails the submission.
  try {
    const event = createConvertEvent({
      eventName: "survey_submitted",
      tenantId: req.tenantId,
      properties: {
        surveyKey: req.surveyKey,
        optionKey: req.selectedOptionKey,
        orderId: req.orderId,
        otherProvided,
      },
    });
    deps.hostPort.emitAnalyticsEvent(event).catch(() => undefined);
  } catch {
    // Dropped.
  }
}

export function surveyRoutes(deps: SurveyDeps): Hono<SignedEnv> {
  const app = new Hono<SignedEnv>();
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
    const req = parsed.data;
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
            ...(claim.approvalRequestId !== null
              ? { approvalRequestId: claim.approvalRequestId }
              : {}),
          },
          200,
        );
      case "write":
        break;
    }

    const outcome = await deps.hostPort
      .writeOrderMetafield({
        tenantId: req.tenantId,
        orderId: req.orderId,
        namespace: claim.target.namespace,
        key: claim.target.key,
        value: claim.target.value,
        type: "single_line_text_field",
      })
      .catch((): MetafieldWriteOutcome => ({ status: "failed", reason: "network_error" }));
    await recordOutcome(deps, req, outcome).catch(() => undefined);

    if (claim.otherProvided !== undefined) {
      emitSubmitted(deps, req, claim.otherProvided);
    }
    return c.json(
      {
        status: "recorded",
        alreadySubmitted: claim.alreadySubmitted,
        metafield: outcome.status,
        ...(outcome.status === "pending_approval" && outcome.requestId !== undefined
          ? { approvalRequestId: outcome.requestId }
          : {}),
      },
      200,
    );
  });
  return app;
}
