import { sanitizeSurveyFreeText, scanForSecretsOrPii } from "@archwayai/convert-config";
import {
  assertValidTenantId,
  isValidUuid,
  withTenantTransaction,
  type TenantTransactionOptions,
} from "@archwayai/convert-db";
import {
  PostgresWorkflowRunner,
  WORKFLOW_KIT_MIGRATION_SQL,
  type StartWorkflowResult,
  type WorkflowPort,
  type WorkflowRunRecord,
  type WorkflowStepContext,
} from "@archwayai/workflow-kit";
import type pg from "pg";
import { z } from "zod";
import { rebuildCopurchaseMatrix } from "./copurchase.ts";
import type { ConvertHostPort, MetafieldWriteOutcome } from "./host-port.ts";
import { lockExperimentRollups, refreshExperimentLiftBatch } from "./lift.ts";

const SURVEY_EXPORT_PAGE_SIZE = 5_000;
export const SURVEY_EXPORT_MAX_ROWS = 100_000;
const EXPORT_REF_MAX_LENGTH = 256;

const SHORT_TX = { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000 } as const;
const EXPORT_TX = { lockTimeoutMs: 5_000, statementTimeoutMs: 60_000 } as const;

export const CONVERT_WORKFLOW_NAMES = {
  rebuildCopurchaseMatrix: "rebuild_copurchase_matrix",
  rollupExperimentLiftDaily: "rollup_experiment_lift_daily",
  backfillSurveyOrderMetafields: "backfill_survey_order_metafields",
  exportSurveyResponses: "export_survey_responses",
  purgeExpiredPostPurchaseState: "purge_expired_post_purchase_state",
} as const;

const TenantIdSchema = z
  .string()
  .refine(isValidUuid, "tenantId must be a canonical UUID")
  .transform((id) => id.toLowerCase());
const IsoDateSchema = z.iso.date();
const KeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
const CancelReasonSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,127}$/);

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

export const PurgeExpiredPostPurchaseInputSchema = z.strictObject({
  tenantId: TenantIdSchema,
  runKey: KeySchema,
  retentionDays: z.int().min(1).max(365).default(30),
  batchLimit: z.int().min(1).max(10_000).default(1_000),
  dryRun: z.boolean().default(false),
});

export type PurgeExpiredPostPurchaseInput = z.input<typeof PurgeExpiredPostPurchaseInputSchema>;
export interface PurgeExpiredPostPurchaseResult {
  readonly dryRun: boolean;
  readonly retentionDays: number;
  readonly cutoffIso: string;
  /**
   * Rows deleted, or on a dry run the rows a run would delete. Whole purchases only, so each count stays within
   * `batchLimit` unless the batch's first purchase alone exceeds it.
   */
  readonly deletedFunnelRows: number;
  readonly deletedLedgerRows: number;
  /** An expired purchase may remain: one past the batch limit, or one skipped while it or the tenant was busy. */
  readonly hasMore: boolean;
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

/**
 * Where survey responses go (a merchant warehouse, a file drop). Returns a reference, never the rows: at most 256
 * characters, with no control characters, credentials, secrets or PII.
 */
export type SurveyExportSink = (input: {
  readonly tenantId: string;
  readonly exportId: string;
  readonly surveyKey: string;
  readonly rows: readonly SurveyExportRow[];
}) => Promise<{ readonly exportRef: string }>;

export interface SurveyExportPage {
  readonly tenantId: string;
  readonly exportId: string;
  readonly surveyKey: string;
  /** Zero-based, in `submittedAt` then `orderId` order. */
  readonly pageIndex: number;
  readonly rows: readonly SurveyExportRow[];
}

/**
 * Receives an export one bounded page at a time instead of all rows at once. A failed export may have delivered some
 * pages, and a retried export starts again from page 0, so key stored pages by `exportId` and `pageIndex`.
 * `complete` returns the same kind of reference as `SurveyExportSink`.
 */
export interface SurveyExportPageSink {
  writePage(page: SurveyExportPage): Promise<void>;
  complete(summary: {
    readonly tenantId: string;
    readonly exportId: string;
    readonly surveyKey: string;
    readonly rowCount: number;
    readonly pageCount: number;
  }): Promise<{ readonly exportRef: string }>;
}

export interface ConvertWorkflowDeps {
  readonly pool: pg.Pool;
  readonly hostPort?: ConvertHostPort | undefined;
  readonly surveyExportSink: SurveyExportSink;
  /** When set, exports stream to it page by page and `surveyExportSink` is not called. */
  readonly surveyExportPageSink?: SurveyExportPageSink | undefined;
}

const WORKFLOW_TABLES = [
  "public.workflow_runs",
  "public.workflow_steps",
  "public.workflow_signals",
];

/**
 * Creates the workflow-kit tables when migration `0015` has not. Idempotent. They hold IDs-only payloads, never
 * tenant data. Once `0015` has created all three tables with row-level security enabled and forced, it owns their
 * schema and this does nothing, so a worker role that does not own them can still start. Any table missing or not
 * forced runs the kit's DDL, which needs table ownership, so a partial schema fails loudly instead of being used.
 */
export async function ensureWorkflowSchema(pool: pg.Pool): Promise<void> {
  const managed = await pool.query<{ ready: number }>(
    `select count(*)::int as ready from pg_catalog.pg_class c
      where c.oid = any (array(select pg_catalog.to_regclass(t) from pg_catalog.unnest($1::text[]) t))
        and c.relrowsecurity and c.relforcerowsecurity`,
    [WORKFLOW_TABLES],
  );
  if (managed.rows[0]?.ready === WORKFLOW_TABLES.length) return;
  await pool.query(WORKFLOW_KIT_MIGRATION_SQL);
}

/** A failure whose message is safe to persist in `workflow_runs` and `workflow_steps`. */
export class WorkflowFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowFailure";
  }
}

/** Maps any error to a message that names no row, connection string, stack or driver detail. */
export function safeWorkflowErrorMessage(error: unknown): string {
  if (error instanceof WorkflowFailure) return error.message;
  const code = (error as { readonly code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
    return `Workflow step failed (database error ${code})`;
  }
  return "Workflow step failed";
}

/** Runs a durable step whose thrown errors reach the runner, and so its tables, only as safe messages. */
function safeStep<T>(
  ctx: WorkflowStepContext,
  stepId: string,
  fn: () => Promise<T>,
  options?: { readonly sideEffect?: boolean },
): Promise<T> {
  return ctx.step(
    stepId,
    async () => {
      try {
        return await fn();
      } catch (error) {
        throw new WorkflowFailure(safeWorkflowErrorMessage(error));
      }
    },
    options,
  );
}

const UNSAFE_REF_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function validExportRef(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > EXPORT_REF_MAX_LENGTH ||
    UNSAFE_REF_CHARS.test(value) ||
    scanForSecretsOrPii(value).length > 0
  ) {
    throw new WorkflowFailure("Survey export returned an invalid export reference");
  }
  return value;
}

/** `lock` holds the tenant row so a concurrent redaction waits; read-only transactions cannot take it. */
async function isActiveTenant(
  client: pg.PoolClient,
  tenantId: string,
  lock: boolean,
): Promise<boolean> {
  const active = await client.query(
    `select 1 from convert.tenants where workspace_id = $1 and status = 'active'${lock ? " for share" : ""}`,
    [tenantId],
  );
  return (active.rowCount ?? 0) > 0;
}

function parseInput<T>(schema: z.ZodType<T, unknown>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new WorkflowFailure(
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
    throw new WorkflowFailure(
      "Invalid workflow input: tenantId does not match the run's workspace",
    );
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
  join convert.tenants t on t.workspace_id = r.workspace_id and t.status = 'active'
  join convert.survey_questions q on q.workspace_id = r.workspace_id and q.survey_id = r.survey_id
  where r.workspace_id = $1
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
  join convert.tenants t on t.workspace_id = r.workspace_id and t.status = 'active'
  join convert.survey_questions q on q.workspace_id = r.workspace_id and q.survey_id = r.survey_id
  cross join lateral (
    select f.entry ->> 'metafieldKey' as follow_up_key
    from jsonb_array_elements(q.follow_up_json) with ordinality as f(entry, position)
    where f.entry ->> 'parentOptionKey' = any(
      case when cardinality(r.selected_option_keys) > 0 then r.selected_option_keys
           else array[r.selected_option_key] end)
    order by f.position
    limit 1
  ) fu
  where r.workspace_id = $1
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
  where workspace_id = $1 and response_id = $2
    and metafield_status = 'pending' and metafield_claimed_at = $3`;
const FOLLOW_UP_OUTCOME_SQL = `update convert.survey_responses
  set follow_up_metafield_status = $4, follow_up_approval_request_id = $5,
      follow_up_metafield_claimed_at = null,
      follow_up_metafield_written_at =
        case when $4 = 'written' then now() else follow_up_metafield_written_at end
  where workspace_id = $1 and response_id = $2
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
      const saved = await withTenantTransaction(
        pool,
        tenantId,
        (client) =>
          client.query(sql, [
            tenantId,
            responseId,
            claimedAt,
            outcome.status,
            outcome.status === "pending_approval" ? (outcome.requestId ?? null) : null,
          ]),
        SHORT_TX,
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
    { readOnly: true, ...SHORT_TX },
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
          { readOnly: true, ...SHORT_TX },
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
  if (!hostPort) throw new WorkflowFailure("Live survey metafield backfill requires hostPort");

  for (const { response_id: id } of candidates.rows) {
    // Take one lease at a time so waiting on another host call cannot age this claim.
    const claim = await withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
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
         from candidate c where r.workspace_id = $1 and r.response_id = c.response_id
         returning r.order_id, r.selected_option_key, c.metafield_namespace, c.metafield_key,
                   r.metafield_claimed_at::text as claimed_at`,
          [...filters, id],
        );
        return result.rows[0];
      },
      SHORT_TX,
    );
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
    const claim = await withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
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
         from candidate c where r.workspace_id = $1 and r.response_id = c.response_id
         returning r.order_id, c.metafield_namespace, c.follow_up_key,
                   coalesce(r.follow_up_option_key, r.follow_up_text) as value,
                   r.follow_up_metafield_claimed_at::text as claimed_at`,
          [...filters, id],
        );
        return result.rows[0];
      },
      SHORT_TX,
    );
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

interface SurveyExportDbRow {
  order_id: string;
  selected_option_key: string;
  other_text: string | null;
  selected_option_keys: string[];
  nps_score: number | null;
  date_answer: Date | string | null;
  submitted_at: Date;
  cursor_at: string;
}

interface ExportCursor {
  readonly at: string;
  readonly orderId: string;
}

const SURVEY_EXPORT_PAGE_SQL = `select order_id, selected_option_key, other_text, selected_option_keys, nps_score,
        date_answer::text as date_answer, submitted_at, submitted_at::text as cursor_at
   from convert.survey_responses
  where workspace_id = $1 and survey_key = $2
    and ($3::timestamptz is null or (submitted_at, order_id) > ($3::timestamptz, $4::text))
  order by submitted_at asc, order_id asc
  limit $5`;

function toExportRow(row: SurveyExportDbRow, surveyKey: string): SurveyExportRow {
  return {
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
  };
}

const EXPORT_TOO_LARGE = `Survey export exceeds ${SURVEY_EXPORT_MAX_ROWS} rows; narrow the export`;
const TENANT_NOT_ACTIVE = "Survey export refused: tenant is not active";

/**
 * Reads the next keyset page, asking for at most one row past the remaining budget so an export over
 * `SURVEY_EXPORT_MAX_ROWS` is refused without reading a whole extra page.
 */
async function readExportPage(
  client: pg.PoolClient,
  tenantId: string,
  surveyKey: string,
  cursor: ExportCursor | null,
  delivered: number,
): Promise<{ readonly rows: SurveyExportRow[]; readonly next: ExportCursor | null }> {
  const limit = Math.min(SURVEY_EXPORT_PAGE_SIZE, SURVEY_EXPORT_MAX_ROWS - delivered + 1);
  const res = await client.query<SurveyExportDbRow>(SURVEY_EXPORT_PAGE_SQL, [
    tenantId,
    surveyKey,
    cursor?.at ?? null,
    cursor?.orderId ?? null,
    limit,
  ]);
  if (delivered + res.rows.length > SURVEY_EXPORT_MAX_ROWS) {
    // Refuse rather than hand the sink a silently partial export.
    throw new WorkflowFailure(EXPORT_TOO_LARGE);
  }
  const last = res.rows.at(-1);
  return {
    rows: res.rows.map((row) => toExportRow(row, surveyKey)),
    next: last && res.rows.length === limit ? { at: last.cursor_at, orderId: last.order_id } : null,
  };
}

async function sinkCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    throw new WorkflowFailure("Survey export failed");
  }
}

/** All rows in one repeatable-read snapshot, then one sink call. Holds at most `SURVEY_EXPORT_MAX_ROWS` rows. */
async function exportAllAtOnce(
  deps: ConvertWorkflowDeps,
  input: ExportSurveyResponsesInput,
): Promise<{ readonly exported: number; readonly exportRef: string }> {
  const { tenantId, surveyKey, exportId } = input;
  const rows = await withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      if (!(await isActiveTenant(client, tenantId, false))) {
        throw new WorkflowFailure(TENANT_NOT_ACTIVE);
      }
      const out: SurveyExportRow[] = [];
      let cursor: ExportCursor | null = null;
      do {
        const page = await readExportPage(client, tenantId, surveyKey, cursor, out.length);
        for (const row of page.rows) out.push(row);
        cursor = page.next;
      } while (cursor !== null);
      return out;
    },
    { readOnly: true, isolationLevel: "repeatable read", ...EXPORT_TX },
  );
  const sent = await sinkCall(() => deps.surveyExportSink({ tenantId, exportId, surveyKey, rows }));
  return { exported: rows.length, exportRef: validExportRef(sent?.exportRef) };
}

const SURVEY_EXPORT_IDS_SQL = `select response_id from convert.survey_responses
  where workspace_id = $1 and survey_key = $2
  order by submitted_at asc, order_id asc, response_id asc
  limit $3`;

const SURVEY_EXPORT_ROWS_SQL = `select order_id, selected_option_key, other_text, selected_option_keys, nps_score,
        date_answer::text as date_answer, submitted_at, submitted_at::text as cursor_at
   from convert.survey_responses
  where workspace_id = $1 and survey_key = $2 and response_id = any($3::uuid[])
  order by submitted_at asc, order_id asc, response_id asc`;

/**
 * Fixes the export's rows up front: one repeatable-read snapshot reads only the ordered response ids, at most one past
 * the cap, so an export over `SURVEY_EXPORT_MAX_ROWS` is refused before any page goes out, whatever commits later.
 * Each page then reads only its own ids in a short transaction that first checks the tenant is still active, so no
 * snapshot stays open while the sink works and an uninstall mid-export stops the next page. A row erased mid-export
 * (customers/redact) is left out rather than sent.
 */
async function exportByPage(
  deps: ConvertWorkflowDeps,
  sink: SurveyExportPageSink,
  input: ExportSurveyResponsesInput,
): Promise<{ readonly exported: number; readonly exportRef: string }> {
  const { tenantId, surveyKey, exportId } = input;
  const ids = await withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      if (!(await isActiveTenant(client, tenantId, false))) {
        throw new WorkflowFailure(TENANT_NOT_ACTIVE);
      }
      const res = await client.query<{ response_id: string }>(SURVEY_EXPORT_IDS_SQL, [
        tenantId,
        surveyKey,
        SURVEY_EXPORT_MAX_ROWS + 1,
      ]);
      if (res.rows.length > SURVEY_EXPORT_MAX_ROWS) throw new WorkflowFailure(EXPORT_TOO_LARGE);
      return res.rows.map((row) => row.response_id);
    },
    { readOnly: true, isolationLevel: "repeatable read", ...EXPORT_TX },
  );
  const readOptions: TenantTransactionOptions = { readOnly: true, ...EXPORT_TX };
  const requireActive = (client: pg.PoolClient) =>
    isActiveTenant(client, tenantId, false).then((active) => {
      if (!active) throw new WorkflowFailure(TENANT_NOT_ACTIVE);
    });
  let delivered = 0;
  let pageIndex = 0;
  for (let start = 0; start < ids.length; start += SURVEY_EXPORT_PAGE_SIZE) {
    const chunk = ids.slice(start, start + SURVEY_EXPORT_PAGE_SIZE);
    const rows = await withTenantTransaction(
      deps.pool,
      tenantId,
      async (client) => {
        await requireActive(client);
        const res = await client.query<SurveyExportDbRow>(SURVEY_EXPORT_ROWS_SQL, [
          tenantId,
          surveyKey,
          chunk,
        ]);
        return res.rows.map((row) => toExportRow(row, surveyKey));
      },
      readOptions,
    );
    if (rows.length === 0) continue;
    await sinkCall(() => sink.writePage({ tenantId, exportId, surveyKey, pageIndex, rows }));
    pageIndex++;
    delivered += rows.length;
  }
  await withTenantTransaction(deps.pool, tenantId, requireActive, readOptions);
  const done = await sinkCall(() =>
    sink.complete({ tenantId, exportId, surveyKey, rowCount: delivered, pageCount: pageIndex }),
  );
  return { exported: delivered, exportRef: validExportRef(done?.exportRef) };
}

/**
 * This tenant's expired purchases, oldest first by (oldest row, reference_id). A purchase is expired only while every
 * funnel row is older than the cutoff by `updated_at` and every ledger row by `signed_at`. $1 tenant, $2 cutoff. The
 * same rule as `convert.purge_expired_post_purchase_rows` (migration 0016).
 */
const EXPIRED_PURCHASES_SQL = `select e.reference_id
   from (select x.reference_id from convert.post_purchase_funnel_state x
          where x.workspace_id = $1 and x.updated_at < $2::timestamptz
         union
         select x.reference_id from convert.post_purchase_changeset_ledger x
          where x.workspace_id = $1 and x.signed_at < $2::timestamptz) e
  cross join lateral (
    select min(x.updated_at) as oldest,
           coalesce(bool_or(x.updated_at >= $2::timestamptz), false) as recent
      from convert.post_purchase_funnel_state x
     where x.workspace_id = $1 and x.reference_id = e.reference_id) f
  cross join lateral (
    select min(x.signed_at) as oldest,
           coalesce(bool_or(x.signed_at >= $2::timestamptz), false) as recent
      from convert.post_purchase_changeset_ledger x
     where x.workspace_id = $1 and x.reference_id = e.reference_id) l
  where not f.recent and not l.recent
  order by least(f.oldest, l.oldest), e.reference_id`;

/** Rows of one purchase, read under its lock; `recent` is any row at or after the cutoff. $1 tenant, $2 reference. */
const PURCHASE_UNDER_LOCK_SQL = `select
    (select count(*)::int from convert.post_purchase_funnel_state
      where workspace_id = $1 and reference_id = $2) as funnel_rows,
    (select count(*)::int from convert.post_purchase_changeset_ledger
      where workspace_id = $1 and reference_id = $2) as ledger_rows,
    exists (select 1 from convert.post_purchase_funnel_state
             where workspace_id = $1 and reference_id = $2 and updated_at >= $3::timestamptz)
    or exists (select 1 from convert.post_purchase_changeset_ledger
                where workspace_id = $1 and reference_id = $2 and signed_at >= $3::timestamptz) as recent`;

/** The per-purchase lock `lockPurchase` (apps/api) and `convert.lock_post_purchase_references` (0015) take. */
const TRY_LOCK_PURCHASE_SQL =
  "select pg_try_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2, 0)) as locked";

/** The tenant post-purchase lock every writer holds shared and `shop/redact` holds exclusive (migration 0016). */
const TRY_SHARE_TENANT_SQL = `select pg_catalog.pg_try_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('convert.post_purchase_tenant:' || $1::uuid::pg_catalog.text, 0)) as acquired`;

const EXPIRED_PURCHASES_PAGE = 200;

interface ExpiredPurchase {
  readonly reference_id: string;
}

/**
 * Deletes, or on a dry run counts, one batch of this tenant's expired purchases as `convert_app`. FORCE RLS confines
 * every statement to the tenant, and the cutoff comes from the database clock in elapsed hours. A purchase leaves both
 * tables together or not at all, so a batch never splits one: purchases are admitted oldest first while their funnel
 * rows and their ledger rows each stay within `batchLimit`, and the first one is always admitted.
 * It first tries the tenant post-purchase lock, shared: while `shop/redact` holds it, the run deletes nothing and
 * reports `hasMore`. Each purchase is then taken with the per-purchase lock the post-purchase API, orders/create
 * linking and customers/redact take, without waiting: a busy purchase is skipped and the scan moves on. A dry run takes
 * the same locks, so it counts exactly what a run would delete. Under the lock the purchase is read again, so a step
 * the API committed after the scan keeps it, and only those live counts decide the batch boundary: a purchase refreshed
 * or deleted since the scan neither ends the batch nor sets `hasMore`. Ledger rows go before funnel rows, the order
 * linking and redaction use.
 */
async function purgeExpiredPostPurchaseState(
  { pool }: ConvertWorkflowDeps,
  {
    tenantId,
    retentionDays,
    batchLimit,
    dryRun,
  }: z.output<typeof PurgeExpiredPostPurchaseInputSchema>,
): Promise<PurgeExpiredPostPurchaseResult> {
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const tenant = await client.query("select 1 from convert.tenants where workspace_id = $1", [
        tenantId,
      ]);
      if ((tenant.rowCount ?? 0) === 0) {
        throw new WorkflowFailure("Post-purchase retention refused: unknown tenant");
      }
      // Elapsed hours, as the database floor counts them: a calendar day is 23 hours across spring-forward.
      // The text form keeps microseconds, so every statement below compares against the exact same instant.
      const clock = await client.query<{ cutoff: string; cutoff_at: Date }>(
        `select c::text as cutoff, c as cutoff_at
           from (select now() - make_interval(hours => $1 * 24) as c) t`,
        [retentionDays],
      );
      const { cutoff, cutoff_at: cutoffAt } = clock.rows[0]!;
      const cutoffIso = cutoffAt.toISOString();
      const shared = await client.query<{ acquired: boolean }>(TRY_SHARE_TENANT_SQL, [tenantId]);
      if (!shared.rows[0]!.acquired) {
        return {
          dryRun,
          retentionDays,
          cutoffIso,
          deletedFunnelRows: 0,
          deletedLedgerRows: 0,
          hasMore: true,
        };
      }
      const selected: string[] = [];
      let funnelRows = 0;
      let ledgerRows = 0;
      let overflow = false;
      let skippedBusy = false;
      await client.query(
        `declare expired_purchases no scroll cursor for ${EXPIRED_PURCHASES_SQL}`,
        [tenantId, cutoff],
      );
      scan: for (;;) {
        const page = await client.query<ExpiredPurchase>(
          `fetch ${EXPIRED_PURCHASES_PAGE} from expired_purchases`,
        );
        for (const candidate of page.rows) {
          const lock = await client.query<{ locked: boolean }>(TRY_LOCK_PURCHASE_SQL, [
            tenantId,
            candidate.reference_id,
          ]);
          if (!lock.rows[0]!.locked) {
            skippedBusy = true;
            continue;
          }
          const current = await client.query<{
            funnel_rows: number;
            ledger_rows: number;
            recent: boolean;
          }>(PURCHASE_UNDER_LOCK_SQL, [tenantId, candidate.reference_id, cutoff]);
          const row = current.rows[0]!;
          if (row.recent || row.funnel_rows + row.ledger_rows === 0) continue;
          if (
            selected.length > 0 &&
            (funnelRows + row.funnel_rows > batchLimit || ledgerRows + row.ledger_rows > batchLimit)
          ) {
            overflow = true;
            break scan;
          }
          selected.push(candidate.reference_id);
          funnelRows += row.funnel_rows;
          ledgerRows += row.ledger_rows;
        }
        if (page.rows.length < EXPIRED_PURCHASES_PAGE) break;
      }
      await client.query("close expired_purchases");
      if (!dryRun && selected.length > 0) {
        const ledger = await client.query(
          `delete from convert.post_purchase_changeset_ledger
            where workspace_id = $1 and reference_id = any($2::text[])`,
          [tenantId, selected],
        );
        const funnel = await client.query(
          `delete from convert.post_purchase_funnel_state
            where workspace_id = $1 and reference_id = any($2::text[])`,
          [tenantId, selected],
        );
        funnelRows = funnel.rowCount ?? 0;
        ledgerRows = ledger.rowCount ?? 0;
      }
      return {
        dryRun,
        retentionDays,
        cutoffIso,
        deletedFunnelRows: funnelRows,
        deletedLedgerRows: ledgerRows,
        hasMore: overflow || skippedBusy,
      };
    },
    SHORT_TX,
  );
}

/**
 * Registers Convert's five workflows. Every step reads and writes only its run's own tenant, and any error a step
 * throws is stored as a safe static message.
 */
export function registerConvertWorkflows(
  runner: PostgresWorkflowRunner,
  deps: ConvertWorkflowDeps,
): void {
  runner.register(CONVERT_WORKFLOW_NAMES.rebuildCopurchaseMatrix, async (raw, ctx) => {
    const { tenantId } = parseTenantInput(RebuildInputSchema, raw, ctx);
    const edges = await safeStep(ctx, "rebuild", () =>
      withTenantTransaction(
        deps.pool,
        tenantId,
        (client) => rebuildCopurchaseMatrix(client, tenantId),
        SHORT_TX,
      ),
    );
    return { edges };
  });

  runner.register(CONVERT_WORKFLOW_NAMES.rollupExperimentLiftDaily, async (raw, ctx) => {
    const { tenantId, rollupDate } = parseTenantInput(LiftInputSchema, raw, ctx);
    const experimentDays = await safeStep(ctx, "refresh_lift", () =>
      withTenantTransaction(
        deps.pool,
        tenantId,
        async (client) => {
          if (!(await isActiveTenant(client, tenantId, true))) return 0;
          const keys = await client.query<{ experiment_key: string; currency_code: string }>(
            `select distinct experiment_key, currency_code from convert.events_rollup_daily
             where workspace_id = $1 and rollup_date = $2 and experiment_key <> '' and block_key = ''
             order by experiment_key, currency_code`,
            [tenantId, rollupDate],
          );
          // Step 2 of the rollup lock hierarchy (`rollupLocksCte`) before any rollup row lock.
          await lockExperimentRollups(
            client,
            tenantId,
            keys.rows.map((key) => ({ experimentKey: key.experiment_key, rollupDate })),
          );
          await refreshExperimentLiftBatch(
            client,
            tenantId,
            keys.rows.map((key) => ({
              rollupDate,
              experimentKey: key.experiment_key,
              currencyCode: key.currency_code,
            })),
          );
          return keys.rows.length;
        },
        SHORT_TX,
      ),
    );
    return { experimentDays };
  });

  runner.register(CONVERT_WORKFLOW_NAMES.backfillSurveyOrderMetafields, async (raw, ctx) => {
    const input = parseTenantInput(BackfillSurveyMetafieldsInputSchema, raw, ctx);
    return safeStep(ctx, "backfill", () => backfillSurveyMetafields(deps, input), {
      sideEffect: true,
    });
  });

  runner.register(CONVERT_WORKFLOW_NAMES.exportSurveyResponses, async (raw, ctx) => {
    const input = parseTenantInput(ExportInputSchema, raw, ctx);
    const pageSink = deps.surveyExportPageSink;
    // Reading and sending share one side-effect step so the rows never land in a step checkpoint.
    return safeStep(
      ctx,
      "export",
      () => (pageSink ? exportByPage(deps, pageSink, input) : exportAllAtOnce(deps, input)),
      { sideEffect: true },
    );
  });

  // Any existing tenant, paused or uninstalled included, still clears its expired post-purchase rows.
  // A destructive purge is a side effect: a run interrupted after its transaction commits halts as
  // unknown_interrupted instead of deleting a second batch. A dry run deletes nothing and may retry.
  runner.register(CONVERT_WORKFLOW_NAMES.purgeExpiredPostPurchaseState, async (raw, ctx) => {
    const input = parsePurgeInput(raw);
    if (input.tenantId !== ctx.workspaceId.toLowerCase()) {
      throw new WorkflowFailure(
        "Invalid workflow input: tenantId does not match the run's workspace",
      );
    }
    return safeStep(ctx, "purge", () => purgeExpiredPostPurchaseState(deps, input), {
      sideEffect: !input.dryRun,
    });
  });
}

/** Reads one of this tenant's workflow runs as `convert_app`; row-level security hides every other tenant's runs. */
export async function getTenantWorkflowRun(
  pool: pg.Pool,
  tenantId: string,
  runId: string,
): Promise<WorkflowRunRecord | null> {
  const tenant = assertValidTenantId(tenantId);
  if (!isValidUuid(runId)) return null;
  return withTenantTransaction(
    pool,
    tenant,
    async (client) => {
      const run = await new PostgresWorkflowRunner({ sql: client }).getRun(runId);
      return run?.workspaceId === tenant ? run : null;
    },
    { readOnly: true, ...SHORT_TX },
  );
}

/** Signals one of this tenant's runs. Returns false for a finished run, or for a run of another tenant. */
export async function signalTenantWorkflowRun(
  pool: pg.Pool,
  tenantId: string,
  runId: string,
  signalName: string,
  payload: Record<string, unknown> = {},
): Promise<boolean> {
  const tenant = assertValidTenantId(tenantId);
  if (!isValidUuid(runId)) return false;
  return withTenantTransaction(
    pool,
    tenant,
    (client) => new PostgresWorkflowRunner({ sql: client }).signal(runId, signalName, payload),
    SHORT_TX,
  );
}

/** Cancels one of this tenant's runs. Returns false for a finished run, or for a run of another tenant. */
export async function cancelTenantWorkflowRun(
  pool: pg.Pool,
  tenantId: string,
  runId: string,
  reason = "cancelled",
): Promise<boolean> {
  const tenant = assertValidTenantId(tenantId);
  if (!CancelReasonSchema.safeParse(reason).success) {
    throw new RangeError("Cancel reason must be 1 to 128 letters, digits, spaces, '_' or '-'");
  }
  if (!isValidUuid(runId)) return false;
  return withTenantTransaction(
    pool,
    tenant,
    (client) => new PostgresWorkflowRunner({ sql: client }).cancel(runId, reason),
    SHORT_TX,
  );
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

/**
 * Parses purge input with a static error: a Zod issue can echo a caller's unknown property name, which must never
 * reach `workflow_runs.error_message`.
 */
function parsePurgeInput(input: unknown): z.output<typeof PurgeExpiredPostPurchaseInputSchema> {
  const parsed = PurgeExpiredPostPurchaseInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new WorkflowFailure("Invalid purge_expired_post_purchase_state input");
  }
  return parsed.data;
}

export async function startPurgeExpiredPostPurchaseState(
  port: WorkflowPort,
  input: PurgeExpiredPostPurchaseInput,
): Promise<StartWorkflowResult> {
  const parsed = parsePurgeInput(input);
  return port.start({
    workspaceId: parsed.tenantId,
    workflowName: CONVERT_WORKFLOW_NAMES.purgeExpiredPostPurchaseState,
    idempotencyKey: `${CONVERT_WORKFLOW_NAMES.purgeExpiredPostPurchaseState}:${parsed.runKey}`,
    input: parsed,
  });
}
