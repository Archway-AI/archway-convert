// Read-only tenant analytics shared by the HTTP analytics routes and the remote MCP server, so each query has one
// definition. Every helper runs on a caller-supplied client inside the caller's tenant (RLS) transaction.
import { evaluateExperiment, type ExperimentDefinition } from "@archwayai/convert-config";
import type { DbClient } from "@archwayai/convert-db";
import type { ConvertKernel, ExperimentVariant, LiftArm } from "@archwayai/convert-rules-engine";
import { z } from "zod";
import { TenantIdSchema } from "./contract.ts";

export const WindowSchema = z.strictObject({
  tenantId: TenantIdSchema,
  days: z.coerce.number().int().min(1).max(365).default(30),
});
export type WindowQuery = z.output<typeof WindowSchema>;

function ratio(n: number, d: number) {
  return d ? n / d : 0;
}

interface Question {
  shopDomain?: string | null;
  key: string;
  prompt: string;
  slot: string;
  enabled: boolean;
  question_type: string;
  options_json: { key: string; label: string }[];
  allow_other: boolean;
  other_label: string | null;
  impressions: number;
  responses: number;
  clarifications: number;
  median: number | null;
  promoters: number;
  passives: number;
  detractors: number;
  currencyCode: string | null;
  answers: {
    key: string;
    count: number;
    clarificationsCount: number;
    attributedRevenueCents: number | null;
  }[];
}

export async function getSurveysSummary(client: DbClient, { tenantId, days }: WindowQuery) {
  // Count respondents and compute the median before expanding multiple selections.
  // Each selected option receives the respondent's full attributed subtotal.
  // The one-row anchor keeps the verified shop domain available when the tenant has no surveys.
  const { rows } = await client.query<Question | (Partial<Question> & { key: null })>(
    `with responses as (
       select survey_key,selected_option_key,selected_option_keys,submit_delta_ms,
              follow_up_submitted_at,nps_score,attributed_revenue_cents,currency_code
       from convert.survey_responses
       where tenant_id=$1 and submitted_at>=now()-make_interval(days=>$2)
     ), totals as (
       select survey_key,count(*)::int as responses,count(follow_up_submitted_at)::int as clarifications,
              percentile_cont(0.5) within group (order by submit_delta_ms) as median,
              count(*) filter (where nps_score>=9)::int as promoters,
              count(*) filter (where nps_score between 7 and 8)::int as passives,
              count(*) filter (where nps_score<=6)::int as detractors,
              -- One currency for the whole survey, or null. Rows with revenue decide it when there are any.
              case when count(*) filter (where attributed_revenue_cents>0) > 0 then
                     case when count(distinct upper(currency_code)) filter (where attributed_revenue_cents>0) = 1
                            and not coalesce(bool_or(currency_code is null) filter (where attributed_revenue_cents>0), false)
                          then min(upper(currency_code)) filter (where attributed_revenue_cents>0) end
                   when count(distinct upper(currency_code)) filter (where currency_code is not null) = 1
                     then min(upper(currency_code)) filter (where currency_code is not null)
              end as currency_code
       from responses group by survey_key
     ), options as (
       select survey_key,option_key as key,count(*)::int as count,
              count(follow_up_submitted_at)::int as "clarificationsCount",
              case when bool_or(currency_code is null) filter (where attributed_revenue_cents>0)
                     or count(distinct currency_code) filter (where attributed_revenue_cents>0) > 1
                     or sum(attributed_revenue_cents)>9007199254740991 then null
                   else coalesce(sum(attributed_revenue_cents),0) end as "attributedRevenueCents"
       from responses cross join lateral unnest(
         case when cardinality(selected_option_keys)>0 then selected_option_keys
              else array[selected_option_key] end
       ) as selected(option_key)
       group by survey_key,option_key
     )
     select q.key,q.prompt,q.slot,q.enabled,q.question_type,q.options_json,q.allow_other,q.other_label,
            coalesce(i.impressions,0) as impressions,coalesce(t.responses,0) as responses,
            coalesce(t.clarifications,0) as clarifications,t.median,
            coalesce(t.promoters,0) as promoters,coalesce(t.passives,0) as passives,
            coalesce(t.detractors,0) as detractors,coalesce(a.answers,'[]') as answers,
            t.currency_code as "currencyCode",
            (select hc.shop_domain
               from convert.tenants t
               join convert.host_connections hc
                 on hc.tenant_id = t.tenant_id
                and hc.host = t.host
                and hc.deployment = t.deployment
              where t.tenant_id = $1
              limit 1) as "shopDomain"
     from (values (1)) anchor(n)
     left join convert.survey_questions q on q.tenant_id=$1
     left join totals t on t.survey_key=q.key
     left join (
       select survey_key,json_agg(options order by key) as answers from options group by survey_key
     ) a on a.survey_key=q.key
     left join (
       select survey_key,count(*)::int as impressions from convert.survey_impressions
       where tenant_id=$1 and impressed_at>=now()-make_interval(days=>$2) group by survey_key
     ) i on i.survey_key=q.key order by q.key`,
    [tenantId, days],
  );
  const questions = rows.filter((row): row is Question => row.key !== null);
  const shopDomain = rows[0]?.shopDomain;
  return {
    tenantId,
    days,
    ...(shopDomain ? { shopDomain } : {}),
    surveys: questions.map((q) => {
      const { responses, promoters, passives, detractors } = q;
      const ratings = promoters + passives + detractors;
      const choice = q.question_type === "single_choice" || q.question_type === "multi_response";
      const answers = new Map(q.answers.map((answer) => [answer.key, answer]));
      const labels = new Map(q.options_json.map((o) => [o.key, o.label]));
      if (q.allow_other && !labels.has("other")) labels.set("other", q.other_label ?? "Other");
      // Retain counts for options removed after submission.
      for (const key of answers.keys()) if (!labels.has(key)) labels.set(key, key);
      const options = choice
        ? Array.from(labels, ([key, label]) => {
            const answer = answers.get(key);
            const count = answer?.count ?? 0;
            return {
              key,
              label,
              count,
              sharePct: 100 * ratio(count, responses),
              clarificationsCount: answer?.clarificationsCount ?? 0,
              // Mixed currencies and totals beyond Number.MAX_SAFE_INTEGER have no single safe total.
              attributedRevenueCents: answer ? answer.attributedRevenueCents : 0,
            };
          })
        : [];
      return {
        surveyKey: q.key,
        questionType: q.question_type,
        medianSubmitDeltaMs: q.median,
        ...(q.question_type === "nps"
          ? {
              nps: {
                score: ratings ? Math.round((100 * (promoters - detractors)) / ratings) : null,
                promoters,
                passives,
                detractors,
              },
            }
          : {}),
        prompt: q.prompt,
        slot: q.slot,
        enabled: q.enabled,
        impressions: q.impressions,
        responses,
        responseRatePct: q.impressions > 0 ? 100 * ratio(responses, q.impressions) : null,
        clarificationsCount: q.clarifications,
        currencyCode: q.currencyCode && /^[A-Z]{3}$/.test(q.currencyCode) ? q.currencyCode : null,
        options,
      };
    }),
  };
}

interface Experiment extends ExperimentDefinition {
  key: string;
  name: string;
  surface: string;
  status: string;
}
interface Counts {
  experiment_key: string;
  variant_key: string;
  exposures: number;
  orders: number;
  revenue: number;
  squares: number;
  mixed_currency: boolean;
}

/** Surveys, experiments and per-arm counts for the overview in ONE round trip, as JSON aggregates. */
export async function loadAnalyticsOverview(client: DbClient, { tenantId, days }: WindowQuery) {
  const {
    rows: [row],
  } = await client.query<{
    surveyImpressions: number;
    surveyResponses: number;
    experiments: Experiment[];
    counts: Array<Counts & { currencyCode: string }>;
    configVersion?: number | null;
    configDigest?: string | null;
    shopDomain?: string | null;
  }>(
    `with bounds as (
       select cutoff,
              (cutoff at time zone 'utc')::date as cutoff_date,
              (((cutoff at time zone 'utc')::date + 1)::timestamp at time zone 'utc') as next_day_utc
       from (select now() - make_interval(days => $2) as cutoff) b
     ), raw_arms as (
       select r.experiment_key, r.variant_key, r.currency_code,
              r.conversion_currency, r.unit_verified,
              r.exposures, r.orders, r.revenue_cents as revenue, r.sum_sq_revenue_cents as squares
       from convert.experiment_exposures_rollup_daily r
       cross join bounds b
       where r.tenant_id = $1 and r.rollup_date > b.cutoff_date and r.exposures > 0
       union all
       select e.experiment_key, e.variant_key, e.currency_code,
              case when e.converted_at is not null
                   then coalesce(e.attributed_currency_code, e.currency_code) end as conversion_currency,
              case when e.converted_at is not null then e.monetary_unit_verified else true end as unit_verified,
              count(*) as exposures, count(e.converted_at) as orders,
              coalesce(sum(e.attributed_revenue_cents) filter (where e.converted_at is not null), 0)::numeric as revenue,
              coalesce(sum(e.attributed_revenue_cents::numeric * e.attributed_revenue_cents)
                filter (where e.converted_at is not null), 0)::numeric as squares
       from convert.experiment_exposures e
       cross join bounds b
       where e.tenant_id = $1 and e.exposed_at >= b.cutoff and e.exposed_at < b.next_day_utc
       group by e.experiment_key, e.variant_key, e.currency_code, 4, 5
     ), arms as materialized (
       select experiment_key, variant_key, currency_code, conversion_currency, unit_verified,
              sum(exposures) as exposures, sum(orders) as orders,
              sum(revenue) as revenue, sum(squares) as squares
       from raw_arms
       group by experiment_key, variant_key, currency_code, conversion_currency, unit_verified
     ), reporting as (
       select coalesce((
         select currency_code from arms where currency_code is not null
         group by currency_code order by sum(exposures) desc, currency_code limit 1
       ), 'USD') as code
     ), counts as (
       select experiment_key, variant_key, code as "currencyCode",
              sum(exposures)::int as exposures, sum(orders)::int as orders,
              coalesce(sum(revenue) filter (where conversion_currency = code and unit_verified), 0)::float8 as revenue,
              coalesce(sum(squares) filter (where conversion_currency = code and unit_verified), 0)::float8 as squares,
              bool_or(orders > 0 and (not unit_verified or conversion_currency is null or conversion_currency <> code)) as mixed_currency
       from arms cross join reporting
       group by experiment_key, variant_key, code
     )
     select
       (select count(*)::int from convert.survey_impressions
         where tenant_id=$1 and impressed_at>=now()-make_interval(days=>$2)) as "surveyImpressions",
       (select count(*)::int from convert.survey_responses
         where tenant_id=$1 and submitted_at>=now()-make_interval(days=>$2)) as "surveyResponses",
       coalesce((select json_agg(x order by x.key)
         from (select key,name,surface,status,variants_json,guardrails_json,
                      convert.experiment_profit_evidence(tenant_id,key,$2) as profit_evidence
               from convert.experiments where tenant_id=$1) x), '[]'::json) as experiments,
       coalesce((select json_agg(c) from counts c), '[]'::json) as counts,
       (select config_version::int from convert.tenants where tenant_id = $1) as "configVersion",
       (select config_digest from convert.tenants where tenant_id = $1) as "configDigest",
       (select hc.shop_domain
          from convert.tenants t
          join convert.host_connections hc
            on hc.tenant_id = t.tenant_id
           and hc.host = t.host
           and hc.deployment = t.deployment
         where t.tenant_id = $1
         limit 1) as "shopDomain"`,
    [tenantId, days],
  );
  const {
    experiments,
    counts,
    surveyImpressions,
    surveyResponses,
    configVersion,
    configDigest,
    shopDomain,
  } = row!;
  return {
    config: { configVersion, configDigest, shopDomain },
    experiments,
    counts,
    totals: {
      surveyImpressions,
      surveyResponses,
      currencyCode: counts[0]?.currencyCode ?? "USD",
    },
  };
}

export function presentAnalyticsOverview(
  kernel: ConvertKernel,
  query: WindowQuery,
  data: Awaited<ReturnType<typeof loadAnalyticsOverview>>,
) {
  const { surveyImpressions, surveyResponses } = data.totals;
  const { configVersion, configDigest, shopDomain } = data.config;
  // Null until one comparison has an order to count. Zero then means "measured, and no gain".
  let incremental: number | null = null;
  const countsByKey = new Map(data.counts.map((r) => [`${r.experiment_key}\0${r.variant_key}`, r]));
  const experiments = data.experiments.flatMap((e) => {
    const arm = ({ variantKey, weight }: ExperimentVariant): LiftArm => {
      const row = countsByKey.get(`${e.key}\0${variantKey}`);
      const rawRevenue = row?.revenue ?? 0;
      const safeRevenue = Number.isSafeInteger(rawRevenue) && rawRevenue >= 0 ? rawRevenue : 0;
      const squares = row?.squares;
      return {
        variantKey,
        weight,
        exposures: row?.exposures ?? 0,
        orders: row?.orders ?? 0,
        accepts: 0,
        revenueCents: safeRevenue,
        // Guard against > 2^53-1 squared revenue overflow; omitting gracefully yields aovLiftPValue: null.
        ...(safeRevenue === rawRevenue && squares !== undefined && Number.isSafeInteger(squares)
          ? { sumSquaredRevenueCents: squares }
          : {}),
      };
    };
    return evaluateExperiment(kernel, e, arm).map(
      ({ control, treatment, result, metrics, decision }) => {
        const controlRow = countsByKey.get(`${e.key}\0${control.variantKey}`);
        const treatmentRow = countsByKey.get(`${e.key}\0${treatment.variantKey}`);
        const monetaryClean =
          !controlRow?.mixed_currency &&
          !treatmentRow?.mixed_currency &&
          Number.isSafeInteger(controlRow?.revenue ?? 0) &&
          Number.isSafeInteger(treatmentRow?.revenue ?? 0);
        if (control.exposures && monetaryClean && control.orders + treatment.orders > 0) {
          incremental = (incremental ?? 0) + metrics.rpsLiftCents * treatment.exposures;
        }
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
          ...decision,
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

          significant,
          statusLabel,
          aovLiftCents:
            monetaryClean && control.orders > 0 && treatment.orders > 0
              ? metrics.aovLiftCents
              : null,
          aovPValue: monetaryClean ? metrics.aovLiftPValue : null,
        };
      },
    );
  });
  return {
    ...query,
    ...data.totals,
    ...(configVersion != null ? { configVersion } : {}),
    ...(configDigest != null ? { configDigest } : {}),
    ...(shopDomain != null ? { shopDomain } : {}),
    activeExperimentsCount: data.experiments.filter((e) => e.status === "running").length,
    incrementalRevenueCents: incremental === null ? null : Math.round(incremental),
    surveyResponseRate: surveyImpressions > 0 ? ratio(surveyResponses, surveyImpressions) : null,
    experiments,
  };
}

/** Overview loaded and presented in one call, for callers that already hold the kernel. */
export async function getAnalyticsOverview(
  client: DbClient,
  kernel: ConvertKernel,
  query: WindowQuery,
) {
  return presentAnalyticsOverview(kernel, query, await loadAnalyticsOverview(client, query));
}

export const COPURCHASE_DEFAULT_LIMIT = 25;
export const COPURCHASE_MAX_LIMIT = 100;

export interface CopurchaseOpportunityQuery {
  readonly tenantId: string;
  readonly sourceProductId?: string | undefined;
  readonly minConfidence?: number | undefined;
  readonly minSupport?: number | undefined;
  readonly limit?: number | undefined;
}

export interface CopurchaseOpportunity {
  readonly sourceProductId: string;
  readonly targetProductId: string;
  readonly targetVariantId: string;
  readonly cooccurrenceCount: number;
  readonly support: number;
  readonly confidence: number;
  readonly lift: number;
}

/** The strongest co-purchase pairs under tenant RLS, best lift first; `limit` is clamped to 1..100. */
export async function getCopurchaseOpportunities(
  client: DbClient,
  { tenantId, sourceProductId, minConfidence, minSupport, limit }: CopurchaseOpportunityQuery,
) {
  const clamped = Math.min(
    COPURCHASE_MAX_LIMIT,
    Math.max(1, Math.trunc(limit ?? COPURCHASE_DEFAULT_LIMIT)),
  );
  const { rows } = await client.query<CopurchaseOpportunity>(
    `select source_product_id as "sourceProductId", target_product_id as "targetProductId",
            target_variant_id as "targetVariantId", cooccurrence_count::int as "cooccurrenceCount",
            support::float8 as support, confidence::float8 as confidence, lift::float8 as lift
       from convert.copurchase_edges
      where tenant_id = $1
        and ($2::text is null or source_product_id = $2)
        and confidence >= $3 and support >= $4
      order by lift desc, confidence desc, cooccurrence_count desc, source_product_id asc,
               target_variant_id asc
      limit $5`,
    [tenantId, sourceProductId ?? null, minConfidence ?? 0, minSupport ?? 0, clamped],
  );
  return { tenantId, limit: clamped, opportunities: rows };
}
