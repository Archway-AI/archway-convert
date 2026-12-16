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
import { refreshExperimentLift } from "./lift.ts";

export const CONVERT_WORKFLOW_NAMES = {
  rebuildCopurchaseMatrix: "rebuild_copurchase_matrix",
  rollupExperimentLiftDaily: "rollup_experiment_lift_daily",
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

export type RebuildCopurchaseMatrixInput = z.infer<typeof RebuildInputSchema>;
export type RollupExperimentLiftDailyInput = z.infer<typeof LiftInputSchema>;
export type ExportSurveyResponsesInput = z.infer<typeof ExportInputSchema>;

export interface SurveyExportRow {
  readonly orderId: string;
  readonly surveyKey: string;
  readonly selectedOptionKey: string;
  readonly otherText: string | null;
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
            const res = await client.query<{
              order_id: string;
              selected_option_key: string;
              other_text: string | null;
              submitted_at: Date;
            }>(
              `select order_id, selected_option_key, other_text, submitted_at
               from convert.survey_responses
               where tenant_id = $1 and survey_key = $2
               order by submitted_at asc, order_id asc`,
              [tenantId, surveyKey],
            );
            return res.rows.map((row): SurveyExportRow => ({
              orderId: row.order_id,
              surveyKey,
              selectedOptionKey: row.selected_option_key,
              otherText: row.other_text,
              submittedAt: row.submitted_at.toISOString(),
            }));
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
