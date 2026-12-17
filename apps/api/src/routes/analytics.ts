import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  computeExperimentLiftWasm,
  loadConvertKernelWasm,
  type ExperimentVariant,
  type LiftArm,
  type ConvertKernel,
} from "@archwayai/convert-rules-engine";
import { Hono, type Handler } from "hono";
import type pg from "pg";
import { z } from "zod";
import { canAdminTenant, type AdminEnv } from "../admin-auth.ts";
import { TenantIdSchema } from "../contract.ts";

const WindowSchema = z.strictObject({
  tenantId: TenantIdSchema,
  days: z.coerce.number().int().min(1).max(365).default(30),
});
type WindowQuery = z.output<typeof WindowSchema>;

function ratio(n: number, d: number) {
  return d ? n / d : 0;
}

interface Question {
  key: string;
  prompt: string;
  slot: string;
  enabled: boolean;
  options_json: { key: string; label: string }[];
  allow_other: boolean;
  other_label: string | null;
  impressions: number;
}

async function surveySummary(client: DbClient, { tenantId, days }: WindowQuery) {
  const { rows: questions } = await client.query<Question>(
    `select q.key,q.prompt,q.slot,q.enabled,q.options_json,q.allow_other,q.other_label,
     coalesce(i.impressions,0) as impressions
     from convert.survey_questions q left join (
     select survey_key,count(*)::int as impressions from convert.survey_impressions
     where tenant_id=$1 and impressed_at>=now()-make_interval(days=>$2) group by survey_key
     ) i on i.survey_key=q.key where q.tenant_id=$1 order by q.key`,
    [tenantId, days],
  );
  const { rows } = await client.query<{
    survey_key: string;
    key: string;
    count: number;
    clarificationsCount: number;
  }>(
    `select survey_key,selected_option_key as key,count(*)::int as count,
     count(follow_up_submitted_at)::int as "clarificationsCount"
     from convert.survey_responses where tenant_id=$1 and submitted_at>=now()-make_interval(days=>$2)
     group by survey_key,selected_option_key`,
    [tenantId, days],
  );
  const bySurvey = new Map<string, Map<string, { count: number; clarificationsCount: number }>>();
  for (const row of rows) {
    let map = bySurvey.get(row.survey_key);
    if (!map) {
      map = new Map();
      bySurvey.set(row.survey_key, map);
    }
    map.set(row.key, { count: row.count, clarificationsCount: row.clarificationsCount });
  }
  return {
    tenantId,
    days,
    surveys: questions.map((q) => {
      const answers = bySurvey.get(q.key);
      let responses = 0;
      let clarificationsCount = 0;
      if (answers) {
        for (const a of answers.values()) {
          responses += a.count;
          clarificationsCount += a.clarificationsCount;
        }
      }
      const labels = new Map(q.options_json.map((o) => [o.key, o.label]));
      if (q.allow_other && !labels.has("other")) labels.set("other", q.other_label ?? "Other");
      // Retain counts for options removed after submission.
      if (answers) {
        for (const key of answers.keys()) if (!labels.has(key)) labels.set(key, key);
      }
      const options = Array.from(labels, ([key, label]) => {
        const answer = answers?.get(key);
        const count = answer?.count ?? 0;
        return {
          key,
          label,
          count,
          sharePct: 100 * ratio(count, responses),
          clarificationsCount: answer?.clarificationsCount ?? 0,
        };
      });
      return {
        surveyKey: q.key,
        prompt: q.prompt,
        slot: q.slot,
        enabled: q.enabled,
        impressions: q.impressions,
        responses,
        responseRatePct: q.impressions > 0 ? 100 * ratio(responses, q.impressions) : null,
        clarificationsCount,
        options,
      };
    }),
  };
}

interface Experiment {
  key: string;
  name: string;
  surface: string;
  status: string;
  variants_json: ExperimentVariant[];
}
interface Counts {
  experiment_key: string;
  variant_key: string;
  exposures: number;
  orders: number;
  revenue: number;
  squares: number;
}

async function overviewData(client: DbClient, { tenantId, days }: WindowQuery) {
  const {
    rows: [totals],
  } = await client.query<{
    surveyImpressions: number;
    surveyResponses: number;
    currencyCode: string;
  }>(
    `select (select count(*)::int from convert.survey_impressions where tenant_id=$1 and impressed_at>=now()-make_interval(days=>$2)) as "surveyImpressions",
     (select count(*)::int from convert.survey_responses where tenant_id=$1 and submitted_at>=now()-make_interval(days=>$2)) as "surveyResponses",
     coalesce((select currency_code from convert.experiment_exposures where tenant_id=$1 and exposed_at>=now()-make_interval(days=>$2)
     and currency_code is not null group by currency_code order by count(*) desc,currency_code limit 1),'USD') as "currencyCode"`,
    [tenantId, days],
  );
  const { rows: experiments } = await client.query<Experiment>(
    `select key,name,surface,status,variants_json from convert.experiments where tenant_id=$1 order by key`,
    [tenantId],
  );
  // Keep conversion & SRM across all exposures; restrict monetary moments to one currency.
  const { rows: counts } = await client.query<Counts>(
    `select experiment_key,variant_key,count(*)::int as exposures,count(converted_at)::int as orders,
     coalesce(sum(attributed_revenue_cents) filter(where converted_at is not null and (currency_code=$3 or currency_code is null)),0)::float8 as revenue,
     coalesce(sum(attributed_revenue_cents::numeric * attributed_revenue_cents) filter(where converted_at is not null and (currency_code=$3 or currency_code is null)),0)::float8 as squares
     from convert.experiment_exposures where tenant_id=$1 and exposed_at>=now()-make_interval(days=>$2)
     group by experiment_key,variant_key`,
    [tenantId, days, totals!.currencyCode],
  );
  return { experiments, counts, totals: totals! };
}

function overview(
  kernel: ConvertKernel,
  query: WindowQuery,
  data: Awaited<ReturnType<typeof overviewData>>,
) {
  const { surveyImpressions, surveyResponses } = data.totals;
  let incremental = 0;
  const countsByKey = new Map(data.counts.map((r) => [`${r.experiment_key}\0${r.variant_key}`, r]));
  const experiments = data.experiments.flatMap((e) => {
    const variants = e.variants_json.filter((v) => v.weight > 0);
    const baseline = variants.find((v) => v.isHoldout) ?? variants[0];
    if (!baseline || variants.length < 2) return [];
    const arm = ({ variantKey, weight }: ExperimentVariant): LiftArm => {
      const row = countsByKey.get(`${e.key}\0${variantKey}`);
      const squares = row?.squares;
      return {
        variantKey,
        weight,
        exposures: row?.exposures ?? 0,
        orders: row?.orders ?? 0,
        accepts: 0,
        revenueCents: row?.revenue ?? 0,
        // Guard against > 2^53-1 squared revenue overflow; omitting gracefully yields aovLiftPValue: null.
        ...(squares !== undefined && Number.isSafeInteger(squares)
          ? { sumSquaredRevenueCents: squares }
          : {}),
      };
    };
    const control = arm(baseline);
    const treatments = variants.filter((v) => v !== baseline).map(arm);
    const result = computeExperimentLiftWasm(kernel, { control, treatments });
    return result.treatments.map((metrics, index) => {
      const treatment = treatments[index]!;
      if (control.exposures) incremental += metrics.rpsLiftCents * treatment.exposures;
      const significant = metrics.isStatisticallySignificant;
      const statusLabel = result.srmDetected
        ? "Sample ratio mismatch"
        : !control.exposures || !treatment.exposures
          ? "Insufficient data"
          : significant
            ? "Significant"
            : "Not significant";
      return {
        experimentKey: e.key,
        name: e.name,
        surface: e.surface,
        status: e.status,
        controlVariantKey: control.variantKey,
        treatmentVariantKey: treatment.variantKey,
        controlExposures: control.exposures,
        controlConversions: control.orders,
        treatmentExposures: treatment.exposures,
        treatmentConversions: treatment.orders,
        expectedWeights: [control.weight, treatment.weight],
        controlRatePct: 100 * result.control.checkoutCompletionRate,
        treatmentRatePct: 100 * metrics.checkoutCompletionRate,
        liftPp: 100 * metrics.conversionLiftAbs,
        ciLowPp: 100 * metrics.conversionLiftCI95[0],
        ciHighPp: 100 * metrics.conversionLiftCI95[1],
        pValue: metrics.pValue,
        srmPValue: result.srmPValue,
        srmWarning: result.srmDetected,
        significant,
        statusLabel,
        aovLiftCents: control.orders > 0 && treatment.orders > 0 ? metrics.aovLiftCents : null,
        aovPValue: metrics.aovLiftPValue,
      };
    });
  });
  return {
    ...query,
    ...data.totals,
    activeExperimentsCount: data.experiments.filter((e) => e.status === "running").length,
    incrementalRevenueCents: Math.round(incremental),
    surveyResponseRate: surveyImpressions > 0 ? ratio(surveyResponses, surveyImpressions) : null,
    experiments,
  };
}

export function analyticsRoutes(pool: pg.Pool) {
  const app = new Hono<AdminEnv>();
  let kernel: Promise<ConvertKernel> | undefined;
  function read<T>(
    load: (client: DbClient, query: WindowQuery) => Promise<T>,
    present: (query: WindowQuery, data: T) => Promise<object>,
  ): Handler<AdminEnv> {
    return async (c) => {
      const parsed = WindowSchema.safeParse(c.req.query());
      if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
      const query = parsed.data;
      if (!canAdminTenant(c.var.admin, query.tenantId)) return c.json({ error: "forbidden" }, 403);
      const data = await withTenantTransaction(
        pool,
        query.tenantId,
        (client) => load(client, query),
        { readOnly: true, isolationLevel: "repeatable read" },
      );
      return c.json(await present(query, data));
    };
  }
  const summary = read(surveySummary, async (_, data) => data);
  app.get("/surveys/summary", summary);
  app.get("/analytics/surveys", summary);
  app.get(
    "/analytics/overview",
    read(overviewData, async (query, data) => {
      if (!kernel) {
        kernel = loadConvertKernelWasm(undefined, "wasm").catch((err) => {
          kernel = undefined;
          throw err;
        });
      }
      return overview(await kernel, query, data);
    }),
  );
  return app;
}
