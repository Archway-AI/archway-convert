import { getSharedConvertKernelWasm } from "@archwayai/convert-rules-engine";
import { promotionPlan } from "./experiment-planning.ts";
import type pg from "pg";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import { canonicalizeProfile, computeProfileDigest } from "./canonical.ts";
import { planProfileDiff, type ProfileDiffPlan } from "./diff.ts";
import { configRevision, toConvertConfigV1 } from "./envelope-v1.ts";
import {
  parseConvertProfile,
  PromoPlacementSchema,
  scanForSecretsOrPii,
  SCHEMA_VERSION,
  type ConvertProfile,
  type HostBinding,
  type ProfileBlock,
  type ProfileExperiment,
  type ProfileLandingPage,
  type ProfileRuleset,
  type ProfileSurvey,
} from "./schema.ts";

export class ConfigValidationError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Invalid convert-profile.json: ${errors.join("; ")}`);
    this.name = "ConfigValidationError";
    this.errors = errors;
  }
}

export class ConfigConflictError extends Error {
  readonly expectedVersion?: number | undefined;
  readonly actualVersion: number;
  readonly expectedDigest?: string | undefined;
  readonly actualDigest: string;

  constructor(params: {
    message: string;
    expectedVersion?: number | undefined;
    actualVersion: number;
    expectedDigest?: string | undefined;
    actualDigest: string;
  }) {
    super(params.message);
    this.name = "ConfigConflictError";
    this.expectedVersion = params.expectedVersion;
    this.actualVersion = params.actualVersion;
    this.expectedDigest = params.expectedDigest;
    this.actualDigest = params.actualDigest;
  }
}

export class TenantNotFoundError extends Error {
  constructor(tenantId: string) {
    super(`Tenant not found or inaccessible under RLS: ${tenantId}`);
    this.name = "TenantNotFoundError";
  }
}

export interface ServiceTxOptions {
  readonly switchRole?: boolean | undefined;
}

export interface ExportProfileResult {
  readonly tenantId: string;
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
}

export interface PlanProfileResult {
  readonly tenantId: string;
  readonly currentVersion: number;
  readonly currentDigest: string;
  readonly plan: ProfileDiffPlan;
}

export interface ApplyProfileOptions extends ServiceTxOptions {
  readonly expectedVersion?: number | undefined;
  readonly expectedDigest?: string | undefined;
  /** Explicit break-glass bypass when neither expectedVersion nor expectedDigest is supplied. */
  readonly force?: boolean | undefined;
  readonly actor: string;
  readonly dryRun?: boolean | undefined;
  /** Runs with the validated profile and, on live applies, the tenant row locked. Throw to roll back. */
  readonly beforeCommit?:
    ((result: ApplyProfileResult, profile: ConvertProfile) => Promise<void>) | undefined;
}

export interface ApplyProfileResult {
  readonly tenantId: string;
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly noOp: boolean;
  readonly version: number;
  readonly digest: string;
  readonly plan: ProfileDiffPlan;
}

interface TenantRow {
  tenant_id: string;
  host: "shopify" | "commerce";
  deployment: string;
  shop_id: string | null;
  client_id: string | null;
  config_version: number;
  config_digest: string | null;
}

function canonicalShopDomain(domain: string): string;
function canonicalShopDomain(domain: string | undefined): string | undefined;
function canonicalShopDomain(domain: string | undefined): string | undefined {
  return domain?.trim().toLowerCase();
}

export async function readCurrentStateInTx(
  client: DbClient,
  tenantId: string,
  lockForUpdate: boolean,
): Promise<{
  tenant: TenantRow;
  profile: ConvertProfile;
  profitKeys: ReadonlySet<string>;
  digest: string;
}> {
  type HostRow = {
    host: "shopify" | "commerce";
    deployment: string;
    shop_domain: string | null;
    api_version: string;
    scopes: string[];
    secret_slot_ref: string | null;
    webhook_secret_slot_ref: string | null;
    checkout_block_provider_id: string | null;
  };
  type RulesetRow = {
    key: string;
    name: string;
    version: number;
    enabled: boolean;
    definition_json: ProfileRuleset;
  };
  type BlockRow = {
    key: string;
    surface: ProfileBlock["surface"];
    slot: string;
    block_type: ProfileBlock["blockType"];
    ruleset_key: string | null;
    display_order: number;
    enabled: boolean;
    config_json: ProfileBlock;
  };
  type Promo = NonNullable<ConvertProfile["promoPlacements"]>[number];
  type PromoRow = Pick<Promo, "key" | "kind" | "enabled"> & { config_json: Promo };
  type SurveyRow = {
    key: string;
    slot: "thank_you_after_details" | "order_status_after_details";
    prompt: string;
    incentive_json: ProfileSurvey["incentive"] | null;
    question_type: NonNullable<ProfileSurvey["questionType"]>;
    target_product_ids: string[];
    target_countries: string[];
    max_selections: number | null;
    options_json: Array<{ key: string; label: string }>;
    follow_up_json: NonNullable<ProfileSurvey["followUpQuestions"]>;
    exclude_order_tags: string[];
    randomize_options: boolean;
    allow_other: boolean;
    other_label: string | null;
    skip_returning_customers: boolean;
    metafield_namespace: string;
    metafield_key: string;
    enabled: boolean;
  };
  type ExperimentRow = {
    key: string;
    name: string;
    surface: ProfileExperiment["surface"];
    slot: string;
    status: ProfileExperiment["status"];
    variants_json: ProfileExperiment["variants"];
    guardrails_json: NonNullable<ProfileExperiment["guardrails"]>;
    winner_variant_key: string | null;
  };
  type PageRow = {
    key: string;
    slug: string;
    title: string;
    cms_document_ref: string;
    mdx_blocks_ref: string | null;
    ruleset_key: string | null;
    experiment_key: string | null;
    bindings_json: Pick<
      ProfileLandingPage,
      "attributeBinding" | "flowBindings" | "pageAst" | "brandKit"
    >;
    offer_bindings_json: ProfileLandingPage["offerBindings"];
    targeting_json: ProfileLandingPage["targeting"];
    enabled: boolean;
  };
  type AggregatedStateRow = {
    host_row: HostRow | null;
    rulesets: RulesetRow[];
    blocks: BlockRow[];
    promos: PromoRow[];
    surveys: SurveyRow[];
    experiments: ExperimentRow[];
    profit_keys: string[];
    pages: PageRow[];
  };

  let tenant: TenantRow | undefined;
  let stateRow: AggregatedStateRow | undefined;

  const aggregatedColumns = `
      array(select experiment_key from convert.experiment_profit_policies
            where tenant_id = t.tenant_id) as profit_keys,
      (select row_to_json(hc) from (
         select host, deployment, shop_domain, api_version, scopes,
                secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id
         from convert.host_connections
         where tenant_id = t.tenant_id and host = t.host and deployment = t.deployment
         limit 1
       ) hc) as host_row,
      coalesce((select json_agg(r order by r.key asc) from (
         select key, name, version, enabled, definition_json
         from convert.rulesets
         where tenant_id = t.tenant_id
       ) r), '[]'::json) as rulesets,
      coalesce((select json_agg(b order by b.surface asc, b.slot asc, b.display_order asc, b.key asc) from (
         select key, surface, slot, block_type, ruleset_key, display_order, enabled, config_json
         from convert.blocks
         where tenant_id = t.tenant_id
       ) b), '[]'::json) as blocks,
      coalesce((select json_agg(p order by p.key asc) from (
         select key, kind, enabled, config_json
         from convert.promo_placements
         where tenant_id = t.tenant_id
       ) p), '[]'::json) as promos,
      coalesce((select json_agg(s order by s.key asc) from (
         select key, slot, prompt, incentive_json, question_type, target_product_ids, target_countries, max_selections,
                options_json, follow_up_json, exclude_order_tags, randomize_options, allow_other, other_label,
                skip_returning_customers, metafield_namespace, metafield_key, enabled
         from convert.survey_questions
         where tenant_id = t.tenant_id
       ) s), '[]'::json) as surveys,
      coalesce((select json_agg(e order by e.key asc) from (
         select key, name, surface, slot, status, variants_json, winner_variant_key, guardrails_json
         from convert.experiments
         where tenant_id = t.tenant_id
       ) e), '[]'::json) as experiments,
      coalesce((select json_agg(lp order by lp.key asc) from (
         select key, slug, title, cms_document_ref, mdx_blocks_ref, ruleset_key, experiment_key,
                offer_bindings_json, targeting_json, enabled, bindings_json
         from convert.landing_pages
         where tenant_id = t.tenant_id
       ) lp), '[]'::json) as pages`;

  if (lockForUpdate) {
    const tenantRes = await client.query<TenantRow>(
      `select tenant_id::text, host, deployment, shop_id, client_id, config_version, config_digest
       from convert.tenants
       where tenant_id = $1 for update`,
      [tenantId],
    );
    tenant = tenantRes.rows[0];
    if (!tenant) {
      throw new TenantNotFoundError(tenantId);
    }
    const aggRes = await client.query<AggregatedStateRow>(
      `select ${aggregatedColumns}
       from convert.tenants t
       where t.tenant_id = $1`,
      [tenantId],
    );
    stateRow = aggRes.rows[0];
  } else {
    const combinedRes = await client.query<TenantRow & AggregatedStateRow>(
      `select t.tenant_id::text, t.host, t.deployment, t.shop_id, t.client_id, t.config_version, t.config_digest,
              ${aggregatedColumns}
       from convert.tenants t
       where t.tenant_id = $1`,
      [tenantId],
    );
    const combined = combinedRes.rows[0];
    if (!combined) {
      throw new TenantNotFoundError(tenantId);
    }
    tenant = {
      tenant_id: combined.tenant_id,
      host: combined.host,
      deployment: combined.deployment,
      shop_id: combined.shop_id,
      client_id: combined.client_id,
      config_version: combined.config_version,
      config_digest: combined.config_digest,
    };
    stateRow = combined;
  }

  const hostRow = stateRow?.host_row ?? undefined;
  const host: HostBinding = {
    adapter: hostRow?.host ?? tenant.host,
    deployment: hostRow?.deployment ?? tenant.deployment,
    ...(tenant.shop_id !== null ? { shopId: tenant.shop_id } : {}),
    ...(tenant.client_id !== null ? { clientId: tenant.client_id } : {}),
    // Rows bound before C-2 may hold a padded or mixed-case domain; the profile only ever carries the canonical form.
    ...(hostRow?.shop_domain ? { shopDomain: canonicalShopDomain(hostRow.shop_domain) } : {}),
    apiVersion: hostRow?.api_version ?? "2026-10",
    scopes: hostRow?.scopes ?? [],
    ...(hostRow?.secret_slot_ref ? { secretSlotRef: hostRow.secret_slot_ref } : {}),
    ...(hostRow?.webhook_secret_slot_ref
      ? { webhookSecretSlotRef: hostRow.webhook_secret_slot_ref }
      : {}),
    ...(hostRow?.checkout_block_provider_id
      ? { checkoutBlockProviderId: hostRow.checkout_block_provider_id }
      : {}),
  };

  // Merge authoritative SQL columns onto JSONB bodies so column-level updates never drift from exports.
  const rulesets: ProfileRuleset[] = (stateRow?.rulesets ?? []).map((row) => ({
    ...row.definition_json,
    id: row.key,
    name: row.name,
    version: row.version,
    enabled: row.enabled,
  }));

  const blocks: ProfileBlock[] = (stateRow?.blocks ?? []).map((row) => {
    const base = {
      ...row.config_json,
      key: row.key,
      surface: row.surface,
      slot: row.slot,
      displayOrder: row.display_order,
      enabled: row.enabled,
    };
    if (row.ruleset_key !== null) {
      return { ...base, rulesetKey: row.ruleset_key } as ProfileBlock;
    }
    const { rulesetKey: _removed, ...withoutRuleset } = base;
    return withoutRuleset as ProfileBlock;
  });

  const surveys: ProfileSurvey[] = (stateRow?.surveys ?? []).map((row) => ({
    key: row.key,
    slot: row.slot,
    prompt: row.prompt,
    ...(row.incentive_json ? { incentive: row.incentive_json } : {}),
    questionType: row.question_type,
    targetProductIds: row.target_product_ids,
    targetCountries: row.target_countries,
    ...(row.max_selections !== null ? { maxSelections: row.max_selections } : {}),
    options: row.options_json,
    ...(row.follow_up_json.length ? { followUpQuestions: row.follow_up_json } : {}),
    ...(row.exclude_order_tags.length ? { excludeOrderTags: row.exclude_order_tags } : {}),
    randomizeOptions: row.randomize_options,
    allowOther: row.allow_other,
    ...(row.other_label !== null ? { otherLabel: row.other_label } : {}),
    skipReturningCustomers: row.skip_returning_customers,
    metafieldNamespace: row.metafield_namespace,
    metafieldKey: row.metafield_key,
    enabled: row.enabled,
  }));

  const experiments: ProfileExperiment[] = (stateRow?.experiments ?? []).map((row) => ({
    key: row.key,
    name: row.name,
    surface: row.surface,
    slot: row.slot,
    status: row.status,
    variants: row.variants_json,
    guardrails: row.guardrails_json,
    ...(row.winner_variant_key !== null ? { winnerVariantKey: row.winner_variant_key } : {}),
  }));

  const landingPages: ProfileLandingPage[] = (stateRow?.pages ?? []).map((row) => ({
    key: row.key,
    slug: row.slug,
    title: row.title,
    cmsDocumentRef: row.cms_document_ref,
    ...(row.mdx_blocks_ref !== null ? { mdxBlocksRef: row.mdx_blocks_ref } : {}),
    ...(row.ruleset_key !== null ? { rulesetKey: row.ruleset_key } : {}),
    ...(row.experiment_key !== null ? { experimentKey: row.experiment_key } : {}),
    attributeBinding: row.bindings_json.attributeBinding,
    flowBindings: row.bindings_json.flowBindings,
    ...(row.bindings_json.pageAst !== undefined ? { pageAst: row.bindings_json.pageAst } : {}),
    ...(row.bindings_json.brandKit !== undefined ? { brandKit: row.bindings_json.brandKit } : {}),
    offerBindings: row.offer_bindings_json,
    targeting: row.targeting_json,
    enabled: row.enabled,
  }));

  const profile = canonicalizeProfile({
    schemaVersion: SCHEMA_VERSION,
    host,
    rulesets,
    blocks,
    surveys,
    promoPlacements: (stateRow?.promos ?? []).map(({ config_json, ...columns }) =>
      PromoPlacementSchema.parse({
        ...config_json,
        ...columns,
      }),
    ),
    experiments,
    landingPages,
  });

  return {
    tenant,
    profile,
    profitKeys: new Set(stateRow!.profit_keys),
    digest: computeProfileDigest(profile),
  };
}

export async function exportProfile(
  pool: pg.Pool,
  tenantId: string,
  options: ServiceTxOptions = {},
): Promise<ExportProfileResult> {
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const { tenant, profile, digest } = await readCurrentStateInTx(client, tenantId, false);
      return {
        tenantId: tenant.tenant_id,
        version: tenant.config_version,
        digest,
        profile,
      };
    },
    {
      isolationLevel: "repeatable read",
      readOnly: true,
      ...(options.switchRole === undefined ? {} : { switchRole: options.switchRole }),
    },
  );
}

const SHOP_DOMAIN_TAKEN = "host.shopDomain is already bound to another active Shopify tenant";
const SHOP_DOMAIN_UNIQUE_INDEX = "uq_convert_host_connections_shopify_active_shop";

/**
 * The tenant's host, deployment, shop and client are fixed at provisioning, and its shop domain and secret refs are
 * fixed once first bound. A profile may bind an unset value once, then only restate it.
 */
export function hostBindingErrors(
  tenant: TenantRow,
  current: HostBinding,
  desired: ConvertProfile,
): string[] {
  const errors: string[] = [];
  if (desired.host.adapter !== tenant.host) {
    errors.push("host.adapter cannot be changed after tenant provisioning");
  }
  if (desired.host.deployment !== tenant.deployment) {
    errors.push("host.deployment cannot be changed after tenant provisioning");
  }
  if (tenant.shop_id !== null && (desired.host.shopId ?? null) !== tenant.shop_id) {
    errors.push("host.shopId cannot be changed after tenant provisioning");
  }
  if (tenant.client_id !== null && (desired.host.clientId ?? null) !== tenant.client_id) {
    errors.push("host.clientId cannot be changed after tenant provisioning");
  }
  if (
    current.shopDomain !== undefined &&
    canonicalShopDomain(desired.host.shopDomain) !== canonicalShopDomain(current.shopDomain)
  ) {
    errors.push("host.shopDomain cannot be changed or cleared once bound");
  }
  for (const field of ["secretSlotRef", "webhookSecretSlotRef"] as const) {
    if (current[field] !== undefined && desired.host[field] !== current[field]) {
      errors.push(`host.${field} cannot be changed or cleared once bound`);
    }
  }
  return errors;
}

/** `hostBindingErrors`, plus a refusal when another active Shopify tenant already owns the desired shop domain. */
export async function hostBindingErrorsInTx(
  client: DbClient,
  state: { readonly tenant: TenantRow; readonly profile: ConvertProfile },
  desired: ConvertProfile,
): Promise<string[]> {
  const errors = hostBindingErrors(state.tenant, state.profile.host, desired);
  const domain = desired.host.adapter === "shopify" ? desired.host.shopDomain : undefined;
  if (errors.length === 0 && domain !== undefined) {
    const claimed = await client.query<{ taken: boolean }>(
      "select convert.is_shopify_shop_claimed_by_other_tenant($1, $2) as taken",
      [state.tenant.tenant_id, domain],
    );
    if (claimed.rows[0]?.taken === true) errors.push(SHOP_DOMAIN_TAKEN);
  }
  return errors;
}

// A profile may restore a running test or keep an existing verdict. Only promotion can
// declare a new winner for an experiment protected by a settlement policy.
export async function profileBindingErrorsInTx(
  client: DbClient,
  state: CurrentTenantState,
  desired: ConvertProfile,
): Promise<string[]> {
  const errors = await hostBindingErrorsInTx(client, state, desired);
  if (!state.profitKeys.size) return errors;
  const current = new Map(state.profile.experiments.map((entry) => [entry.key, entry]));
  for (const experiment of desired.experiments) {
    if (!experiment.winnerVariantKey || !state.profitKeys.has(experiment.key)) continue;
    const previous = current.get(experiment.key);
    if (
      previous?.winnerVariantKey !== experiment.winnerVariantKey ||
      previous.status !== experiment.status ||
      JSON.stringify(previous.variants) !== JSON.stringify(experiment.variants)
    ) {
      errors.push("Use promote-winner to verify profit before declaring this winner.");
      break;
    }
  }
  return errors;
}

export async function planProfile(
  pool: pg.Pool,
  tenantId: string,
  desiredInput: unknown,
  options: ServiceTxOptions = {},
): Promise<PlanProfileResult> {
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const state = await readCurrentStateInTx(client, tenantId, false);
      const { tenant, profile, digest } = state;
      const diff = planProfileDiff(profile, desiredInput);
      const parsed = parseConvertProfile(desiredInput);
      const bindingErrors = parsed.ok
        ? await profileBindingErrorsInTx(client, state, parsed.value)
        : [];
      const plan =
        bindingErrors.length === 0
          ? diff
          : {
              ...diff,
              valid: false,
              validationErrors: [...diff.validationErrors, ...bindingErrors],
            };
      return {
        tenantId: tenant.tenant_id,
        currentVersion: tenant.config_version,
        currentDigest: digest,
        plan,
      };
    },
    {
      isolationLevel: "repeatable read",
      readOnly: true,
      ...(options.switchRole === undefined ? {} : { switchRole: options.switchRole }),
    },
  );
}

async function reconcileTenantProfileInTx(
  client: DbClient,
  tenantId: string,
  profile: ConvertProfile,
): Promise<void> {
  // 1. Host connection (single active binding per tenant)
  await client.query(
    `delete from convert.host_connections
     where tenant_id = $1 and (host <> $2 or deployment <> $3)`,
    [tenantId, profile.host.adapter, profile.host.deployment],
  );
  await client
    .query(
      `insert into convert.host_connections
      (tenant_id, host, deployment, shop_domain, api_version, scopes, secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')
     on conflict (tenant_id, host, deployment) do update set
       shop_domain = excluded.shop_domain,
       api_version = excluded.api_version,
       scopes = excluded.scopes,
       secret_slot_ref = excluded.secret_slot_ref,
       webhook_secret_slot_ref = excluded.webhook_secret_slot_ref,
       checkout_block_provider_id = excluded.checkout_block_provider_id,
       updated_at = now()`,
      [
        tenantId,
        profile.host.adapter,
        profile.host.deployment,
        profile.host.shopDomain ?? null,
        profile.host.apiVersion,
        profile.host.scopes,
        profile.host.secretSlotRef ?? null,
        profile.host.webhookSecretSlotRef ?? null,
        profile.host.checkoutBlockProviderId ?? null,
      ],
    )
    .catch((error: unknown) => {
      // A concurrent claim that slipped past the pre-check still fails as a validation error, never a 500.
      const pgError = error as { code?: string; constraint?: string };
      if (pgError.code === "23505" && pgError.constraint === SHOP_DOMAIN_UNIQUE_INDEX) {
        throw new ConfigValidationError([SHOP_DOMAIN_TAKEN]);
      }
      throw error;
    });

  // 2. Rulesets
  const rulesetKeys = profile.rulesets.map((r) => r.id);
  await client.query(
    `delete from convert.rulesets where tenant_id = $1 and not (key = any($2::text[]))`,
    [tenantId, rulesetKeys],
  );
  if (profile.rulesets.length > 0) {
    await client.query(
      `insert into convert.rulesets (tenant_id, key, name, version, enabled, definition_json)
       select $1, r.key, r.name, r.version, r.enabled, r.definition_json
       from jsonb_to_recordset($2::jsonb)
         as r(key text, name text, version integer, enabled boolean, definition_json jsonb)
       on conflict (tenant_id, key) do update set
         name = excluded.name,
         version = excluded.version,
         enabled = excluded.enabled,
         definition_json = excluded.definition_json,
         updated_at = now()`,
      [
        tenantId,
        JSON.stringify(
          profile.rulesets.map((rs) => ({
            key: rs.id,
            name: rs.name,
            version: rs.version,
            enabled: rs.enabled,
            definition_json: rs,
          })),
        ),
      ],
    );
  }

  // 3. Blocks
  const blockKeys = profile.blocks.map((b) => b.key);
  await client.query(
    `delete from convert.blocks where tenant_id = $1 and not (key = any($2::text[]))`,
    [tenantId, blockKeys],
  );
  if (profile.blocks.length > 0) {
    await client.query(
      `insert into convert.blocks
        (tenant_id, key, surface, slot, block_type, ruleset_key, display_order, enabled, config_json)
       select $1, r.key, r.surface, r.slot, r.block_type, r.ruleset_key, r.display_order, r.enabled, r.config_json
       from jsonb_to_recordset($2::jsonb)
         as r(
           key text,
           surface text,
           slot text,
           block_type text,
           ruleset_key text,
           display_order integer,
           enabled boolean,
           config_json jsonb
         )
       on conflict (tenant_id, key) do update set
         surface = excluded.surface,
         slot = excluded.slot,
         block_type = excluded.block_type,
         ruleset_key = excluded.ruleset_key,
         display_order = excluded.display_order,
         enabled = excluded.enabled,
         config_json = excluded.config_json,
         updated_at = now()`,
      [
        tenantId,
        JSON.stringify(
          profile.blocks.map((block) => ({
            key: block.key,
            surface: block.surface,
            slot: block.slot,
            block_type: block.blockType,
            ruleset_key: block.rulesetKey ?? null,
            display_order: block.displayOrder,
            enabled: block.enabled,
            config_json: block,
          })),
        ),
      ],
    );
  }

  const promos = profile.promoPlacements ?? [];
  await client.query(
    "delete from convert.promo_placements where tenant_id=$1 and not (key=any($2::text[]))",
    [tenantId, promos.map((p) => p.key)],
  );
  if (promos.length > 0) {
    await client.query(
      `insert into convert.promo_placements (tenant_id, key, kind, enabled, config_json)
       select $1, r.key, r.kind, r.enabled, r.config_json
       from jsonb_to_recordset($2::jsonb)
         as r(key text, kind text, enabled boolean, config_json jsonb)
       on conflict (tenant_id, key) do update set
         kind = excluded.kind,
         enabled = excluded.enabled,
         config_json = excluded.config_json,
         updated_at = now()`,
      [
        tenantId,
        JSON.stringify(
          promos.map((promo) => ({
            key: promo.key,
            kind: promo.kind,
            enabled: promo.enabled,
            config_json: promo,
          })),
        ),
      ],
    );
  }

  // 4. Surveys (historical survey_responses survive via ON DELETE SET NULL (survey_id))
  const surveyKeys = profile.surveys.map((s) => s.key);
  await client.query(
    `delete from convert.survey_questions where tenant_id = $1 and not (key = any($2::text[]))`,
    [tenantId, surveyKeys],
  );
  if (profile.surveys.length > 0) {
    // Use jsonb_to_recordset so JSON string arrays convert directly into PG text[] columns (avoiding text[][] unnest).
    await client.query(
      `insert into convert.survey_questions
        (tenant_id, key, slot, prompt, options_json, randomize_options, allow_other, other_label,
         skip_returning_customers, metafield_namespace, metafield_key, enabled, follow_up_json, exclude_order_tags,
         question_type, target_product_ids, target_countries, max_selections, incentive_json)
       select
         $1,
         r.key,
         r.slot,
         r.prompt,
         r.options_json,
         r.randomize_options,
         r.allow_other,
         r.other_label,
         r.skip_returning_customers,
         r.metafield_namespace,
         r.metafield_key,
         r.enabled,
         r.follow_up_json,
         coalesce(r.exclude_order_tags, '{}'::text[]),
         r.question_type,
         coalesce(r.target_product_ids, '{}'::text[]),
         coalesce(r.target_countries, '{}'::text[]),
         r.max_selections,
         case when jsonb_typeof(r.incentive_json) = 'null' then null else r.incentive_json end
       from jsonb_to_recordset($2::jsonb)
         as r(
           key text,
           slot text,
           prompt text,
           options_json jsonb,
           randomize_options boolean,
           allow_other boolean,
           other_label text,
           skip_returning_customers boolean,
           metafield_namespace text,
           metafield_key text,
           enabled boolean,
           follow_up_json jsonb,
           exclude_order_tags text[],
           question_type text,
           target_product_ids text[],
           target_countries text[],
           max_selections integer,
           incentive_json jsonb
         )
       on conflict (tenant_id, key) do update set
         slot = excluded.slot,
         prompt = excluded.prompt,
         incentive_json = excluded.incentive_json,
         question_type = excluded.question_type,
         target_product_ids = excluded.target_product_ids,
         target_countries = excluded.target_countries,
         max_selections = excluded.max_selections,
         options_json = excluded.options_json,
         follow_up_json = excluded.follow_up_json,
         exclude_order_tags = excluded.exclude_order_tags,
         randomize_options = excluded.randomize_options,
         allow_other = excluded.allow_other,
         other_label = excluded.other_label,
         skip_returning_customers = excluded.skip_returning_customers,
         metafield_namespace = excluded.metafield_namespace,
         metafield_key = excluded.metafield_key,
         enabled = excluded.enabled,
         updated_at = now()`,
      [
        tenantId,
        JSON.stringify(
          profile.surveys.map((survey) => ({
            key: survey.key,
            slot: survey.slot,
            prompt: survey.prompt,
            options_json: survey.options,
            randomize_options: survey.randomizeOptions,
            allow_other: survey.allowOther,
            other_label: survey.otherLabel ?? null,
            skip_returning_customers: survey.skipReturningCustomers,
            metafield_namespace: survey.metafieldNamespace,
            metafield_key: survey.metafieldKey,
            enabled: survey.enabled,
            follow_up_json: survey.followUpQuestions ?? [],
            exclude_order_tags: survey.excludeOrderTags ?? [],
            question_type: survey.questionType ?? "single_choice",
            target_product_ids: survey.targetProductIds ?? [],
            target_countries: survey.targetCountries ?? [],
            max_selections: survey.maxSelections ?? null,
            incentive_json: survey.incentive ?? null,
          })),
        ),
      ],
    );
  }

  // 5. Experiments (historical experiment_exposures survive via ON DELETE SET NULL (experiment_id))
  const experimentKeys = profile.experiments.map((e) => e.key);
  await client.query(
    `delete from convert.experiments where tenant_id = $1 and not (key = any($2::text[]))`,
    [tenantId, experimentKeys],
  );
  if (profile.experiments.length > 0) {
    await client.query(
      `insert into convert.experiments
        (tenant_id, key, name, surface, slot, status, variants_json, winner_variant_key, guardrails_json, started_at, ended_at)
       select
         $1,
         r.key,
         r.name,
         r.surface,
         r.slot,
         r.status,
         r.variants_json,
         r.winner_variant_key,
         r.guardrails_json,
         case when r.status = 'running' then now() else null end,
         case when r.status in ('concluded', 'archived') then now() else null end
       from jsonb_to_recordset($2::jsonb)
         as r(
           key text,
           name text,
           surface text,
           slot text,
           status text,
           variants_json jsonb,
           winner_variant_key text,
           guardrails_json jsonb
         )
       on conflict (tenant_id, key) do update set
         name = excluded.name,
         surface = excluded.surface,
         slot = excluded.slot,
         status = excluded.status,
         variants_json = excluded.variants_json,
         guardrails_json = excluded.guardrails_json,
         winner_variant_key = excluded.winner_variant_key,
         started_at = case
           when excluded.status = 'running' and convert.experiments.started_at is null then now()
           else convert.experiments.started_at
         end,
         ended_at = case
           when excluded.status in ('concluded', 'archived') and convert.experiments.ended_at is null then now()
           when excluded.status = 'running' then null
           else convert.experiments.ended_at
         end,
         updated_at = now()`,
      [
        tenantId,
        JSON.stringify(
          profile.experiments.map((exp) => ({
            key: exp.key,
            name: exp.name,
            surface: exp.surface,
            slot: exp.slot,
            status: exp.status,
            variants_json: exp.variants,
            winner_variant_key: exp.winnerVariantKey ?? null,
            guardrails_json: exp.guardrails ?? {},
          })),
        ),
      ],
    );
  }

  // 6. Landing pages (slug uniqueness is DEFERRABLE INITIALLY DEFERRED so swaps commit cleanly)
  const pageKeys = profile.landingPages.map((p) => p.key);
  await client.query(
    `delete from convert.landing_pages where tenant_id = $1 and not (key = any($2::text[]))`,
    [tenantId, pageKeys],
  );
  if (profile.landingPages.length > 0) {
    await client.query(
      `insert into convert.landing_pages
        (tenant_id, key, slug, title, cms_document_ref, mdx_blocks_ref, ruleset_key, experiment_key,
         offer_bindings_json, targeting_json, enabled, bindings_json)
       select
         $1,
         r.key,
         r.slug,
         r.title,
         r.cms_document_ref,
         r.mdx_blocks_ref,
         r.ruleset_key,
         r.experiment_key,
         r.offer_bindings_json,
         r.targeting_json,
         r.enabled,
         r.bindings_json
       from jsonb_to_recordset($2::jsonb)
         as r(
           key text,
           slug text,
           title text,
           cms_document_ref text,
           mdx_blocks_ref text,
           ruleset_key text,
           experiment_key text,
           offer_bindings_json jsonb,
           targeting_json jsonb,
           enabled boolean,
           bindings_json jsonb
         )
       on conflict (tenant_id, key) do update set
         slug = excluded.slug,
         title = excluded.title,
         cms_document_ref = excluded.cms_document_ref,
         mdx_blocks_ref = excluded.mdx_blocks_ref,
         ruleset_key = excluded.ruleset_key,
         experiment_key = excluded.experiment_key,
         bindings_json = excluded.bindings_json,
         offer_bindings_json = excluded.offer_bindings_json,
         targeting_json = excluded.targeting_json,
         enabled = excluded.enabled,
         updated_at = now()`,
      [
        tenantId,
        JSON.stringify(
          profile.landingPages.map((page) => ({
            key: page.key,
            slug: page.slug,
            title: page.title,
            cms_document_ref: page.cmsDocumentRef,
            mdx_blocks_ref: page.mdxBlocksRef ?? null,
            ruleset_key: page.rulesetKey ?? null,
            experiment_key: page.experimentKey ?? null,
            offer_bindings_json: page.offerBindings,
            targeting_json: page.targeting,
            enabled: page.enabled,
            bindings_json: {
              attributeBinding: page.attributeBinding,
              flowBindings: page.flowBindings,
              ...(page.pageAst !== undefined ? { pageAst: page.pageAst } : {}),
              ...(page.brandKit !== undefined ? { brandKit: page.brandKit } : {}),
            },
          })),
        ),
      ],
    );
  }
}

/**
 * Single governed Config-as-Code apply path shared across Admin UI, HTTP API, CLI, and MCP.
 * Enforces strict validation, optimistic concurrency, idempotency, PG18 FORCE RLS, and audit logging.
 */
export async function applyProfile(
  pool: pg.Pool,
  tenantId: string,
  desiredInput: unknown,
  options: ApplyProfileOptions,
): Promise<ApplyProfileResult> {
  const parsed = parseConvertProfile(desiredInput);
  if (!parsed.ok) {
    throw new ConfigValidationError(parsed.errors);
  }

  const actor = validateActor(options.actor);
  const dryRun = options.dryRun ?? false;
  if (
    !dryRun &&
    !options.force &&
    options.expectedVersion === undefined &&
    options.expectedDigest === undefined
  ) {
    throw new ConfigValidationError([
      "apply requires expectedVersion or expectedDigest for optimistic concurrency (or explicit force: true)",
    ]);
  }

  const canonicalDesired = canonicalizeProfile(parsed.value);

  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const state = await readCurrentStateInTx(client, tenantId, !dryRun);
      return persistProfileInTx(client, state, canonicalDesired, {
        actor,
        dryRun,
        beforeCommit: options.beforeCommit,
        verify: () => checkPreconditions(state.tenant, state.digest, options),
      });
    },
    {
      ...(dryRun ? { isolationLevel: "repeatable read" as const, readOnly: true } : {}),
      ...(options.switchRole === undefined ? {} : { switchRole: options.switchRole }),
    },
  );
}

export type CurrentTenantState = Awaited<ReturnType<typeof readCurrentStateInTx>>;

/**
 * The single config write path. Rejects host-binding changes, runs `verify`, plans, commits on a live apply with
 * changes (reconcile, version + digest bump, audit log), then runs `beforeCommit`. Callers lock the tenant row on
 * live applies.
 */
export async function persistProfileInTx(
  client: DbClient,
  state: CurrentTenantState,
  canonicalDesired: ConvertProfile,
  options: {
    readonly actor: string;
    readonly dryRun: boolean;
    readonly beforeCommit?: ApplyProfileOptions["beforeCommit"];
    readonly verify?: (() => void) | undefined;
  },
): Promise<ApplyProfileResult> {
  const { tenant, profile: currentProfile, digest: currentDigest } = state;
  const bindingErrors = await profileBindingErrorsInTx(client, state, canonicalDesired);
  if (bindingErrors.length > 0) throw new ConfigValidationError(bindingErrors);
  options.verify?.();
  const desiredDigest = computeProfileDigest(canonicalDesired);
  const plan = planProfileDiff(currentProfile, canonicalDesired);

  const applied = !options.dryRun && plan.hasChanges;
  const version = applied
    ? await commitProfile(client, tenant, canonicalDesired, desiredDigest, options.actor, plan)
    : tenant.config_version;
  const result = {
    tenantId: tenant.tenant_id,
    applied,
    dryRun: options.dryRun,
    noOp: !plan.hasChanges,
    version,
    digest: applied ? desiredDigest : currentDigest,
    plan,
  };
  await options.beforeCommit?.(result, canonicalDesired);
  return result;
}

export function validateActor(raw: string) {
  const actor = typeof raw === "string" ? raw.trim() : "";
  if (!actor || actor.length > 128) {
    throw new ConfigValidationError(["actor must be a non-empty string of at most 128 characters"]);
  }
  const actorSecurityIssues = scanForSecretsOrPii(actor, "$.actor");
  if (actorSecurityIssues.length > 0) {
    throw new ConfigValidationError(actorSecurityIssues);
  }

  return actor;
}

type Preconditions = Pick<ApplyProfileOptions, "expectedVersion" | "expectedDigest">;
function checkPreconditions(tenant: TenantRow, currentDigest: string, options: Preconditions) {
  if (options.expectedVersion !== undefined && tenant.config_version !== options.expectedVersion) {
    throw new ConfigConflictError({
      message: `Optimistic concurrency conflict: expected version ${options.expectedVersion}, found ${tenant.config_version}`,
      expectedVersion: options.expectedVersion,
      actualVersion: tenant.config_version,
      expectedDigest: options.expectedDigest,
      actualDigest: currentDigest,
    });
  }

  if (options.expectedDigest !== undefined && currentDigest !== options.expectedDigest) {
    throw new ConfigConflictError({
      message: `Optimistic concurrency conflict: expected digest ${options.expectedDigest}, found ${currentDigest}`,
      expectedVersion: options.expectedVersion,
      actualVersion: tenant.config_version,
      expectedDigest: options.expectedDigest,
      actualDigest: currentDigest,
    });
  }
}

async function commitProfile(
  client: DbClient,
  tenant: TenantRow,
  canonicalDesired: ConvertProfile,
  desiredDigest: string,
  actor: string,
  plan: ProfileDiffPlan,
) {
  const tenantId = tenant.tenant_id;
  await reconcileTenantProfileInTx(client, tenantId, canonicalDesired);

  const nextVersion = tenant.config_version + 1;
  await client.query(
    `update convert.tenants
         set shop_id = coalesce(shop_id, $2),
             client_id = coalesce(client_id, $3),
             config_version = $4,
             config_digest = $5,
             updated_at = now()
         where tenant_id = $1`,
    [
      tenantId,
      canonicalDesired.host.shopId ?? null,
      canonicalDesired.host.clientId ?? null,
      nextVersion,
      desiredDigest,
    ],
  );

  await client.query(
    `insert into convert.config_audit_log
          (tenant_id, from_version, to_version, profile_digest, actor, summary_json)
         values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      tenantId,
      tenant.config_version,
      nextVersion,
      desiredDigest,
      actor,
      JSON.stringify(plan.summary),
    ],
  );

  return nextVersion;
}

export interface PromoteExperimentWinnerOptions extends Preconditions, ServiceTxOptions {
  /** The `archway.convert.config.v1` revision (`cfg_<16 hex>`), verified under the tenant row lock. */
  readonly expectedRevision?: string | undefined;
  readonly actor: string;
  readonly experimentKey: string;
  readonly winnerVariantKey: string;
  /** Bypasses guardrails and SRM, and allows concluding on the control variant. Recorded in the audit summary. */
  readonly force?: boolean | undefined;
  /** Lets a caller that already authenticates the operator omit `expectedVersion` and `expectedDigest`. */
  readonly allowUncheckedPrecondition?: boolean | undefined;
}

export class ExperimentNotFoundError extends Error {
  constructor() {
    super("Experiment not found");
    this.name = "ExperimentNotFoundError";
  }
}

/** Only running or paused experiments can be promoted. */
export class InactiveExperimentError extends ConfigValidationError {
  constructor() {
    super(["Only running or paused experiments can be promoted"]);
    this.name = "InactiveExperimentError";
  }
}

/** The experiment already concluded with a different winner. */
export class ExperimentConcludedError extends ConfigConflictError {
  constructor(params: ConstructorParameters<typeof ConfigConflictError>[0]) {
    super(params);
    this.name = "ExperimentConcludedError";
  }
}

type PromotionPlan = NonNullable<Awaited<ReturnType<typeof promotionPlan>>>;
type Treatment = PromotionPlan["treatments"][number];

/** `unknown`: the key names no variant of the experiment. `control`: a control variant without `force`. */
export class InvalidWinnerError extends ConfigValidationError {
  readonly reason: "unknown" | "control";
  readonly winnerVariantKey: string;
  constructor(reason: "unknown" | "control", winnerVariantKey: string) {
    super(["winnerVariantKey must identify a non-holdout active treatment variant"]);
    this.name = "InvalidWinnerError";
    this.reason = reason;
    this.winnerVariantKey = winnerVariantKey;
  }
}

export class PromotionGuardrailError extends Error {
  readonly treatment: Treatment;
  readonly guardrailReasons: readonly string[];
  readonly srmWarning: boolean;
  readonly srmPValue: number | null;
  readonly bayesianWinProbability: number;
  constructor(treatment: Treatment) {
    super("Experiment promotion guardrails not met");
    this.name = "PromotionGuardrailError";
    this.treatment = treatment;
    this.guardrailReasons = treatment.guardrailReasons;
    this.srmWarning = treatment.srmWarning;
    this.srmPValue = treatment.srmPValue;
    this.bayesianWinProbability = treatment.bayesianWinProbability;
  }
}

const EXPECTED_REVISION_RE = /^cfg_[0-9a-f]{16}$/;

/** The single promotion path for the CLI, MCP and HTTP API. */
export async function promoteExperimentWinner(
  pool: pg.Pool,
  tenantId: string,
  options: PromoteExperimentWinnerOptions,
) {
  const actor = validateActor(options.actor);
  const { experimentKey, winnerVariantKey } = options;
  const force = options.force ?? false;
  if (
    !options.allowUncheckedPrecondition &&
    options.expectedRevision === undefined &&
    options.expectedVersion === undefined &&
    options.expectedDigest === undefined
  ) {
    throw new ConfigValidationError([
      "Promotion requires expectedRevision, expectedVersion or expectedDigest",
    ]);
  }
  if (
    options.expectedRevision !== undefined &&
    !EXPECTED_REVISION_RE.test(options.expectedRevision)
  ) {
    throw new ConfigValidationError(["expectedRevision must be cfg_<16 lowercase hex>"]);
  }
  const kernel = await getSharedConvertKernelWasm();
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const { tenant, profile, digest } = await readCurrentStateInTx(client, tenantId, true);
      checkPreconditions(tenant, digest, options);
      if (options.expectedRevision !== undefined) {
        // The live revision covers the locked profile and host binding, so any drift since export is caught here.
        const currentRevision = configRevision(toConvertConfigV1(profile));
        if (currentRevision !== options.expectedRevision) {
          throw new ConfigConflictError({
            message: `Optimistic concurrency conflict: expected revision ${options.expectedRevision}, found ${currentRevision}`,
            expectedVersion: options.expectedVersion,
            actualVersion: tenant.config_version,
            expectedDigest: options.expectedDigest,
            actualDigest: digest,
          });
        }
      }
      const experiment = profile.experiments.find((e) => e.key === experimentKey);
      if (!experiment) throw new ExperimentNotFoundError();
      const result = { tenantId: tenant.tenant_id, experimentKey, winnerVariantKey };
      if (experiment.status === "concluded") {
        if (experiment.winnerVariantKey !== winnerVariantKey)
          throw new ExperimentConcludedError({
            message: "Experiment already concluded with a different winner",
            actualVersion: tenant.config_version,
            actualDigest: digest,
            expectedDigest: options.expectedDigest,
            expectedVersion: options.expectedVersion,
          });
        return { ...result, promoted: false, noOp: true, version: tenant.config_version, digest };
      }
      if (experiment.status !== "running" && experiment.status !== "paused")
        throw new InactiveExperimentError();
      const plan = await promotionPlan(client, kernel, tenant.tenant_id, experimentKey);
      if (!plan) throw new ExperimentNotFoundError();
      const winnerVariant = experiment.variants.find((v) => v.variantKey === winnerVariantKey);
      if (!winnerVariant) throw new InvalidWinnerError("unknown", winnerVariantKey);
      // Control is a property of the winning variant itself, never inferred from the treatment list.
      const isControl = winnerVariant.isHoldout === true;
      if (isControl && (!force || plan.profitRequired))
        throw new InvalidWinnerError("control", winnerVariantKey);
      const treatment = isControl
        ? undefined
        : plan.treatments.find((t) => t.treatmentVariantKey === winnerVariantKey);
      if (!isControl && !treatment) throw new InvalidWinnerError("unknown", winnerVariantKey);
      if (
        treatment &&
        (!force || plan.profitRequired) &&
        (!treatment.guardrailsPassed || treatment.srmWarning)
      ) {
        throw new PromotionGuardrailError(treatment);
      }
      await client.query(
        `update convert.experiments
         set status = 'concluded', winner_variant_key = $3, ended_at = now(), updated_at = now()
         where tenant_id = $1 and key = $2`,
        [tenantId, experimentKey, winnerVariantKey],
      );
      const after = await readCurrentStateInTx(client, tenantId, false);
      const version = tenant.config_version + 1;
      await client.query(
        "update convert.tenants set config_version = $2, config_digest = $3, updated_at = now() where tenant_id = $1",
        [tenantId, version, after.digest],
      );
      await client.query(
        `insert into convert.config_audit_log
           (tenant_id, from_version, to_version, profile_digest, actor, summary_json)
         values ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          tenantId,
          tenant.config_version,
          version,
          after.digest,
          actor,
          JSON.stringify({
            action: "promote_winner",
            experimentKey,
            winnerVariantKey,
            force,
            days: plan.days,
            ...(treatment ?? { controlVariantKey: winnerVariantKey }),
          }),
        ],
      );
      return { ...result, promoted: true, noOp: false, version, digest: after.digest };
    },
    options.switchRole === undefined ? {} : { switchRole: options.switchRole },
  );
}
