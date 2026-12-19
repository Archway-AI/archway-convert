import { sanitizeSurveyFreeText, scanForSecretsOrPii } from "@archwayai/convert-config";
import { isValidUuid, withTenantTransaction } from "@archwayai/convert-db";
import {
  WORKFLOW_KIT_MIGRATION_SQL,
  type PostgresWorkflowRunner,
  type StartWorkflowResult,
  type WorkflowPort,
  type WorkflowStepContext,
} from "@archwayai/workflow-kit";
import type pg from "pg";
import { z } from "zod";
import { rebuildCopurchaseMatrix } from "./copurchase.ts";
import type { ConvertHostPort, MetafieldWriteOutcome } from "./host-port.ts";
import { lockExperimentRollups, refreshExperimentLift } from "./lift.ts";

const SURVEY_EXPORT_PAGE_SIZE = 5_000;
const SURVEY_EXPORT_MAX_ROWS = 100_000;

export const CONVERT_WORKFLOW_NAMES = {
  rebuildCopurchaseMatrix: "rebuild_copurchase_matrix",
  rollupExperimentLiftDaily: "rollup_experiment_lift_daily",
  backfillSurveyOrderMetafields: "backfill_survey_order_metafields",
  exportSurveyResponses: "export_survey_responses",
} as const;

const TenantIdSchema = z
  .string()
  .refine(isValidUuid, "tenantId must be a canonical UUID")
  .transform((id) => id.toLowerCase());
const IsoDateSchema = z.iso.date();
const KeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);

const RebuildInputSchema = z
  .object({ tenantId: TenantIdSchema, requestedOn: IsoDateSchema })
  .strict();
const LiftInputSchema = z.object({ tenantId: TenantIdSchema, rollupDate: IsoDateSchema }).strict();
const ExportInputSchema = z
  .object({ tenantId: TenantIdSchema, surveyKey: KeySchema, exportId: KeySchema })
  .strict();

const ZonedIsoSchema = z.iso
  .datetime({ offset: true })
  .refine((v) => !v.startsWith("0000"), "ISO year must be >= 0001");

export const BackfillSurveyMetafieldsInputSchema = z
  .strictObject({
    tenantId: TenantIdSchema,
    runKey: KeySchema,
    surveyKey: KeySchema.optional(),
    sinceIso: ZonedIsoSchema.optional(),
    untilIso: ZonedIsoSchema.optional(),
    limit: z.int().min(1).max(500).default(100),
    dryRun: z.boolean().default(false),
    stalePendingMinutes: z.int().min(1).max(1440).default(15),
    maxAttempts: z.int().min(1).max(20).default(5),
  })
  .refine(
    ({ sinceIso, untilIso }) =>
      !sinceIso || !untilIso || Date.parse(sinceIso) <= Date.parse(untilIso),
    { path: ["untilIso"], message: "untilIso must not precede sinceIso" },
  );

export type BackfillSurveyMetafieldsInput = z.input<typeof BackfillSurveyMetafieldsInputSchema>;
export interface BackfillSurveyMetafieldsResult {
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly claimed: number;
  readonly written: number;
  readonly pendingApproval: number;
  readonly failed: number;
  readonly skipped: number;
}

export type RebuildCopurchaseMatrixInput = z.infer<typeof RebuildInputSchema>;
export type RollupExperimentLiftDailyInput = z.infer<typeof LiftInputSchema>;
export type ExportSurveyResponsesInput = z.infer<typeof ExportInputSchema>;

export interface SurveyExportRow {
  readonly orderId: string;
  readonly surveyKey: string;
  readonly selectedOptionKey: string;
  readonly otherText: string | null;
  readonly selectedOptionKeys: readonly string[];
  readonly npsScore: number | null;
  /** `YYYY-MM-DD`. */
  readonly dateAnswer: string | null;
  readonly submittedAt: string;
}

/** Where survey responses go (a merchant warehouse, a file drop). Returns a reference, never the rows. */
export type SurveyExportSink = (input: {
  readonly tenantId: string;
  readonly exportId: string;
  readonly surveyKey: string;
  readonly rows: readonly SurveyExportRow[];
}) => Promise<{ readonly exportRef: string }>;

export interface ConvertWorkflowDeps {
  readonly pool: pg.Pool;
  readonly hostPort?: ConvertHostPort | undefined;
  readonly surveyExportSink: SurveyExportSink;
}

/** Creates the workflow-kit tables. Idempotent. They hold IDs-only payloads, never tenant data. */
export async function ensureWorkflowSchema(pool: pg.Pool): Promise<void> {
  await pool.query(WORKFLOW_KIT_MIGRATION_SQL);
}

function parseInput<T>(schema: z.ZodType<T, unknown>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new Error(
      `Invalid workflow input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

/** A run only ever touches the tenant it was started for: its input must name its own workspace. */
function parseTenantInput<T extends { readonly tenantId: string }>(
  schema: z.ZodType<T, unknown>,
  input: unknown,
  ctx: WorkflowStepContext,
): T {
  const parsed = parseInput(schema, input);
  if (parsed.tenantId !== ctx.workspaceId.toLowerCase()) {
    throw new Error("Invalid workflow input: tenantId does not match the run's workspace");
  }
  return parsed;
}

interface SurveyClaim {
  order_id: string;
  metafield_namespace: string;
  metafield_key: string;
  selected_option_key: string;
  claimed_at: string;
}

async function writeSurveyMetafield(
  host: ConvertHostPort,
  tenantId: string,
  claim: SurveyClaim,
): Promise<MetafieldWriteOutcome> {
  const value = claim.selected_option_key;
  if (!KeySchema.safeParse(value).success || scanForSecretsOrPii(value).length > 0) {
    return { status: "failed", reason: "refused" };
  }
  try {
    return await host.writeOrderMetafield({
      tenantId,
      orderId: claim.order_id,
      namespace: claim.metafield_namespace,
      key: claim.metafield_key,
      value,
      type: "single_line_text_field",
    });
  } catch {
    return { status: "failed", reason: "network_error" };
  }
}

const ELIGIBLE_SURVEY_RESPONSES = `
  from convert.survey_responses r
  join convert.tenants t on t.tenant_id = r.tenant_id and t.status = 'active'
  join convert.survey_questions q on q.tenant_id = r.tenant_id and q.survey_id = r.survey_id
  where r.tenant_id = $1
    and r.metafield_attempts < $6
    and (r.metafield_status = 'failed' or (
      r.metafield_status = 'pending'
      and r.submitted_at <= now() - make_interval(mins => $2)
      and (r.metafield_claimed_at is null or r.metafield_claimed_at <= now() - make_interval(mins => $2))
    ))
    and q.metafield_namespace is not null and q.metafield_key is not null
    and ($3::text is null or r.survey_key = $3)
    and ($4::timestamptz is null or r.submitted_at >= $4)
    and ($5::timestamptz is null or r.submitted_at <= $5)`;

/** The first follow-up entry whose parent option the response selected, when it names a distinct metafield. */
const ELIGIBLE_FOLLOW_UP_RESPONSES = `
  from convert.survey_responses r
  join convert.tenants t on t.tenant_id = r.tenant_id and t.status = 'active'
  join convert.survey_questions q on q.tenant_id = r.tenant_id and q.survey_id = r.survey_id
  cross join lateral (
    select f.entry ->> 'metafieldKey' as follow_up_key
    from jsonb_array_elements(q.follow_up_json) with ordinality as f(entry, position)
    where f.entry ->> 'parentOptionKey' = any(
      case when cardinality(r.selected_option_keys) > 0 then r.selected_option_keys
           else array[r.selected_option_key] end)
    order by f.position
    limit 1
  ) fu
  where r.tenant_id = $1
    and r.follow_up_submitted_at is not null
    and r.follow_up_metafield_attempts < $6
    and (r.follow_up_metafield_status = 'failed' or (
      r.follow_up_metafield_status = 'pending'
      and r.follow_up_submitted_at <= now() - make_interval(mins => $2)
      and (r.follow_up_metafield_claimed_at is null
           or r.follow_up_metafield_claimed_at <= now() - make_interval(mins => $2))
    ))
    and q.metafield_namespace is not null
    and fu.follow_up_key is not null
    and fu.follow_up_key is distinct from q.metafield_key
    and ($3::text is null or r.survey_key = $3)
    and ($4::timestamptz is null or r.submitted_at >= $4)
    and ($5::timestamptz is null or r.submitted_at <= $5)`;

interface FollowUpClaim {
  order_id: string;
  metafield_namespace: string;
  follow_up_key: string;
  value: string | null;
  claimed_at: string;
}

function singleLineValue(raw: string | null): string | null {
  if (raw === null) return null;
  const collapsed = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .trim();
  return collapsed.length > 0 ? collapsed : null;
}

async function writeFollowUpMetafield(
  host: ConvertHostPort,
  tenantId: string,
  claim: FollowUpClaim,
): Promise<MetafieldWriteOutcome> {
  const value = singleLineValue(claim.value);
  if (value === null || sanitizeSurveyFreeText(value) === null) {
    return { status: "failed", reason: "refused" };
  }
  try {
    return await host.writeOrderMetafield({
      tenantId,
      orderId: claim.order_id,
      namespace: claim.metafield_namespace,
      key: claim.follow_up_key,
      value,
      type: "single_line_text_field",
    });
  } catch {
    return { status: "failed", reason: "network_error" };
  }
}

const PRIMARY_OUTCOME_SQL = `update convert.survey_responses
  set metafield_status = $4, approval_request_id = $5, metafield_claimed_at = null,
      metafield_written_at = case when $4 = 'written' then now() else metafield_written_at end
  where tenant_id = $1 and response_id = $2
    and metafield_status = 'pending' and metafield_claimed_at = $3`;
const FOLLOW_UP_OUTCOME_SQL = `update convert.survey_responses
  set follow_up_metafield_status = $4, follow_up_approval_request_id = $5,
      follow_up_metafield_claimed_at = null,
      follow_up_metafield_written_at =
        case when $4 = 'written' then now() else follow_up_metafield_written_at end
  where tenant_id = $1 and response_id = $2
    and follow_up_metafield_status = 'pending' and follow_up_metafield_claimed_at = $3`;

async function recordBackfillOutcomeWithRetry(
  pool: pg.Pool,
  tenantId: string,
  responseId: string,
  claimedAt: string,
  outcome: MetafieldWriteOutcome,
  sql: string = PRIMARY_OUTCOME_SQL,
): Promise<number | null> {
  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const saved = await withTenantTransaction(pool, tenantId, (client) =>
        client.query(sql, [
          tenantId,
          responseId,
          claimedAt,
          outcome.status,
          outcome.status === "pending_approval" ? (outcome.requestId ?? null) : null,
        ]),
      );
      return saved.rowCount ?? 0;
    } catch {
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
      }
    }
  }
  return null;
}

async function backfillSurveyMetafields(
  { pool, hostPort }: ConvertWorkflowDeps,
  {
    tenantId,
    surveyKey,
    sinceIso,
    untilIso,
    limit,
    dryRun,
    stalePendingMinutes,
    maxAttempts,
  }: z.output<typeof BackfillSurveyMetafieldsInputSchema>,
): Promise<BackfillSurveyMetafieldsResult> {
  const filters = [tenantId, stalePendingMinutes, surveyKey, sinceIso, untilIso, maxAttempts];
  const candidates = await withTenantTransaction(
    pool,
    tenantId,
    (client) =>
      client.query<{ response_id: string }>(
        `select r.response_id ${ELIGIBLE_SURVEY_RESPONSES}
       order by r.metafield_attempts asc, r.submitted_at asc, r.order_id asc, r.response_id asc limit $7`,
        [...filters, limit],
      ),
    { readOnly: true },
  );
  const followUpBudget = limit - candidates.rows.length;
  const followUpCandidates =
    followUpBudget > 0
      ? await withTenantTransaction(
          pool,
          tenantId,
          (client) =>
            client.query<{ response_id: string }>(
              `select r.response_id ${ELIGIBLE_FOLLOW_UP_RESPONSES}
               order by r.follow_up_metafield_attempts asc, r.follow_up_submitted_at asc, r.order_id asc, r.response_id asc
               limit $7`,
              [...filters, followUpBudget],
            ),
          { readOnly: true },
        )
      : { rows: [] };
  const counts = {
    dryRun,
    scanned: candidates.rows.length + followUpCandidates.rows.length,
    claimed: 0,
    written: 0,
    pendingApproval: 0,
    failed: 0,
    skipped: 0,
  };
  if (dryRun) return counts;
  if (!hostPort) throw new Error("Live survey metafield backfill requires hostPort");

  for (const { response_id: id } of candidates.rows) {
    // Take one lease at a time so waiting on another host call cannot age this claim.
    const claim = await withTenantTransaction(pool, tenantId, async (client) => {
      const result = await client.query<SurveyClaim>(
        `with candidate as (
           select r.response_id, q.metafield_namespace, q.metafield_key
           ${ELIGIBLE_SURVEY_RESPONSES}
             and r.response_id = $7 for update of r skip locked
         )
         update convert.survey_responses r
         set metafield_status = 'pending',
             metafield_claimed_at = now(),
             metafield_attempts = r.metafield_attempts + 1
         from candidate c where r.tenant_id = $1 and r.response_id = c.response_id
         returning r.order_id, r.selected_option_key, c.metafield_namespace, c.metafield_key,
                   r.metafield_claimed_at::text as claimed_at`,
        [...filters, id],
      );
      return result.rows[0];
    });
    if (!claim) {
      counts.skipped++;
      continue;
    }
    counts.claimed++;
    const outcome = await writeSurveyMetafield(hostPort, tenantId, claim);
    const savedRows = await recordBackfillOutcomeWithRetry(
      pool,
      tenantId,
      id,
      claim.claimed_at,
      outcome,
    );
    if (!savedRows) counts.skipped++;
    else counts[outcome.status === "pending_approval" ? "pendingApproval" : outcome.status]++;
  }

  for (const { response_id: id } of followUpCandidates.rows) {
    const claim = await withTenantTransaction(pool, tenantId, async (client) => {
      const result = await client.query<FollowUpClaim>(
        `with candidate as (
           select r.response_id, q.metafield_namespace, fu.follow_up_key
           ${ELIGIBLE_FOLLOW_UP_RESPONSES}
             and r.response_id = $7 for update of r skip locked
         )
         update convert.survey_responses r
         set follow_up_metafield_status = 'pending',
             follow_up_metafield_claimed_at = now(),
             follow_up_metafield_attempts = r.follow_up_metafield_attempts + 1
         from candidate c where r.tenant_id = $1 and r.response_id = c.response_id
         returning r.order_id, c.metafield_namespace, c.follow_up_key,
                   coalesce(r.follow_up_option_key, r.follow_up_text) as value,
                   r.follow_up_metafield_claimed_at::text as claimed_at`,
        [...filters, id],
      );
      return result.rows[0];
    });
    if (!claim) {
      counts.skipped++;
      continue;
    }
    counts.claimed++;
    const outcome = await writeFollowUpMetafield(hostPort, tenantId, claim);
    const savedRows = await recordBackfillOutcomeWithRetry(
      pool,
      tenantId,
      id,
      claim.claimed_at,
      outcome,
      FOLLOW_UP_OUTCOME_SQL,
    );
    if (!savedRows) counts.skipped++;
    else counts[outcome.status === "pending_approval" ? "pendingApproval" : outcome.status]++;
  }
  return counts;
}

export function registerConvertWorkflows(
  runner: PostgresWorkflowRunner,
  deps: ConvertWorkflowDeps,
): void {
  runner.register(CONVERT_WORKFLOW_NAMES.rebuildCopurchaseMatrix, async (raw, ctx) => {
    const { tenantId } = parseTenantInput(RebuildInputSchema, raw, ctx);
    const edges = await ctx.step("rebuild", () =>
      withTenantTransaction(deps.pool, tenantId, (client) =>
        rebuildCopurchaseMatrix(client, tenantId),
      ),
    );
    return { edges };
  });

  runner.register(CONVERT_WORKFLOW_NAMES.rollupExperimentLiftDaily, async (raw, ctx) => {
    const { tenantId, rollupDate } = parseTenantInput(LiftInputSchema, raw, ctx);
    const experimentDays = await ctx.step("refresh_lift", () =>
      withTenantTransaction(deps.pool, tenantId, async (client) => {
        const keys = await client.query<{ experiment_key: string; currency_code: string }>(
          `select distinct experiment_key, currency_code from convert.events_rollup_daily
           where tenant_id = $1 and rollup_date = $2 and experiment_key <> '' and block_key = ''
           order by experiment_key, currency_code`,
          [tenantId, rollupDate],
        );
        // Step 2 of the rollup lock hierarchy (`rollupLocksCte`) before any rollup row lock.
        await lockExperimentRollups(
          client,
          tenantId,
          keys.rows.map((key) => ({ experimentKey: key.experiment_key, rollupDate })),
        );
        for (const key of keys.rows) {
          await refreshExperimentLift(client, tenantId, {
            rollupDate,
            experimentKey: key.experiment_key,
            currencyCode: key.currency_code,
          });
        }
        return keys.rows.length;
      }),
    );
    return { experimentDays };
  });

  runner.register(CONVERT_WORKFLOW_NAMES.backfillSurveyOrderMetafields, async (raw, ctx) => {
    const input = parseTenantInput(BackfillSurveyMetafieldsInputSchema, raw, ctx);
    return ctx.step("backfill", () => backfillSurveyMetafields(deps, input), { sideEffect: true });
  });

  runner.register(CONVERT_WORKFLOW_NAMES.exportSurveyResponses, async (raw, ctx) => {
    const { tenantId, surveyKey, exportId } = parseTenantInput(ExportInputSchema, raw, ctx);
    // Reading and sending share one side-effect step so the rows never land in a step checkpoint.
    return ctx.step(
      "export",
      async () => {
        const rows = await withTenantTransaction(
          deps.pool,
          tenantId,
          async (client) => {
            const out: SurveyExportRow[] = [];
            let cursor: { at: string; orderId: string } | null = null;
            // Keyset pages inside one repeatable-read snapshot: bounded work_mem per query, one consistent view.
            for (;;) {
              const res: pg.QueryResult<{
                order_id: string;
                selected_option_key: string;
                other_text: string | null;
                selected_option_keys: string[];
                nps_score: number | null;
                date_answer: Date | string | null;
                submitted_at: Date;
                cursor_at: string;
              }> = await client.query(
                `select order_id, selected_option_key, other_text, selected_option_keys, nps_score,
                        date_answer::text as date_answer, submitted_at, submitted_at::text as cursor_at
                 from convert.survey_responses
                 where tenant_id = $1 and survey_key = $2
                   and ($3::timestamptz is null or (submitted_at, order_id) > ($3::timestamptz, $4::text))
                 order by submitted_at asc, order_id asc
                 limit $5`,
                [
                  tenantId,
                  surveyKey,
                  cursor?.at ?? null,
                  cursor?.orderId ?? null,
                  SURVEY_EXPORT_PAGE_SIZE,
                ],
              );
              for (const row of res.rows) {
                out.push({
                  orderId: row.order_id,
                  surveyKey,
                  selectedOptionKey: row.selected_option_key,
                  otherText: row.other_text,
                  selectedOptionKeys: row.selected_option_keys,
                  npsScore: row.nps_score,
                  dateAnswer:
                    row.date_answer instanceof Date
                      ? row.date_answer.toISOString().slice(0, 10)
                      : row.date_answer,
                  submittedAt: row.submitted_at.toISOString(),
                });
              }
              if (out.length > SURVEY_EXPORT_MAX_ROWS) {
                // Refuse rather than hand the sink a silently partial export.
                throw new Error(
                  `Survey export exceeds ${SURVEY_EXPORT_MAX_ROWS} rows; narrow the export`,
                );
              }
              const last = res.rows.at(-1);
              if (res.rows.length < SURVEY_EXPORT_PAGE_SIZE || !last) return out;
              cursor = { at: last.cursor_at, orderId: last.order_id };
            }
          },
          { readOnly: true, isolationLevel: "repeatable read" },
        );
        const { exportRef } = await deps.surveyExportSink({ tenantId, exportId, surveyKey, rows });
        return { exported: rows.length, exportRef };
      },
      { sideEffect: true },
    );
  });
}

export async function startRebuildCopurchaseMatrix(
  port: WorkflowPort,
  input: RebuildCopurchaseMatrixInput,
): Promise<StartWorkflowResult> {
  const parsed = parseInput(RebuildInputSchema, input);
  return port.start({
    workspaceId: parsed.tenantId,
    workflowName: CONVERT_WORKFLOW_NAMES.rebuildCopurchaseMatrix,
    idempotencyKey: `${CONVERT_WORKFLOW_NAMES.rebuildCopurchaseMatrix}:${parsed.requestedOn}`,
    input: parsed,
  });
}

export async function startRollupExperimentLiftDaily(
  port: WorkflowPort,
  input: RollupExperimentLiftDailyInput,
): Promise<StartWorkflowResult> {
  const parsed = parseInput(LiftInputSchema, input);
  return port.start({
    workspaceId: parsed.tenantId,
    workflowName: CONVERT_WORKFLOW_NAMES.rollupExperimentLiftDaily,
    idempotencyKey: `${CONVERT_WORKFLOW_NAMES.rollupExperimentLiftDaily}:${parsed.rollupDate}`,
    input: parsed,
  });
}

export async function startExportSurveyResponses(
  port: WorkflowPort,
  input: ExportSurveyResponsesInput,
): Promise<StartWorkflowResult> {
  const parsed = parseInput(ExportInputSchema, input);
  return port.start({
    workspaceId: parsed.tenantId,
    workflowName: CONVERT_WORKFLOW_NAMES.exportSurveyResponses,
    idempotencyKey: `${CONVERT_WORKFLOW_NAMES.exportSurveyResponses}:${parsed.exportId}`,
    input: parsed,
  });
}

export async function startBackfillSurveyOrderMetafields(
  port: WorkflowPort,
  input: BackfillSurveyMetafieldsInput,
): Promise<StartWorkflowResult> {
  const parsed = parseInput(BackfillSurveyMetafieldsInputSchema, input);
  return port.start({
    workspaceId: parsed.tenantId,
    workflowName: CONVERT_WORKFLOW_NAMES.backfillSurveyOrderMetafields,
    idempotencyKey: `${CONVERT_WORKFLOW_NAMES.backfillSurveyOrderMetafields}:${parsed.runKey}`,
    input: parsed,
  });
}
