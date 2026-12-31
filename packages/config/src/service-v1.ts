import type pg from "pg";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  canonicalCompactJson,
  configRevision,
  ConfigV1Error,
  CONVERT_CONFIG_SCHEMA_ID,
  CONVERT_CONFIG_SCHEMA_VERSION,
  diffConvertConfigV1,
  fromConvertConfigV1,
  LEGACY_CONVERT_PROFILE_ADAPTER,
  parseExpectedRevisionValue,
  parsePlanHashValue,
  sha256Hex,
  toConvertConfigV1,
  validateConvertConfigV1,
  type ConvertConfigDiffPlan,
  type ConvertConfigDocumentV1,
} from "./envelope-v1.ts";
import {
  cartTransformBundlesHaveAmounts,
  scanForSecretsOrPii,
  type ConvertProfile,
  type ProfileBlock,
} from "./schema.ts";
import {
  ConfigValidationError,
  exportProfile,
  hostBindingErrorsInTx,
  persistProfileInTx,
  readCurrentStateInTx,
  TenantNotFoundError,
  validateActor,
  type ApplyProfileOptions,
  type ServiceTxOptions,
} from "./service.ts";

const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;

export interface ExportConfigV1Result {
  readonly tenantId: string;
  readonly version: number;
  readonly revision: string;
  readonly content_sha256: string;
  readonly config: ConvertConfigDocumentV1;
}

export interface DiffConfigV1Options extends ServiceTxOptions {
  readonly overlay?: Record<string, unknown> | null | undefined;
  readonly prune?: boolean | undefined;
}

export interface ApplyConfigV1Options extends DiffConfigV1Options {
  readonly actor: string;
  /** Defaults to true: a caller must opt in to a write. */
  readonly dryRun?: boolean | undefined;
  /** Required on a live apply. Accepts the ETag form (`"cfg_..."`). */
  readonly expectedRevision?: string | undefined;
  /** Required on a live apply: the `plan_hash` of the reviewed plan. */
  readonly planHash?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  /**
   * Optional caller-level canonical fingerprint (e.g., `{ pageKey, patch }` for `convert_page_patch_apply`)
   * mixed into `request_hash` so distinct operations cannot collide on the same idempotency key.
   */
  readonly idempotencyFingerprint?: string | undefined;
  /** Optional policy hook evaluated inside the locked transaction after planning and before persistence. */
  readonly validatePlan?: ((plan: ConvertConfigDiffPlan) => void) | undefined;
  readonly beforeCommit?: ApplyProfileOptions["beforeCommit"];
}

export interface ConfigApplyReceiptV1 {
  readonly schema: typeof CONVERT_CONFIG_SCHEMA_ID;
  readonly schema_version: typeof CONVERT_CONFIG_SCHEMA_VERSION;
  readonly adapted_from: typeof LEGACY_CONVERT_PROFILE_ADAPTER | null;
  readonly tenant_id: string;
  readonly dry_run: boolean;
  readonly applied: boolean;
  readonly idempotent_replay: boolean;
  readonly idempotency_key: string | null;
  readonly version: number;
  readonly revision: string;
  readonly before_revision: string;
  readonly after_revision: string;
  readonly content_sha256: string;
  readonly plan: ConvertConfigDiffPlan;
  readonly config: ConvertConfigDocumentV1;
  /**
   * The pre-apply document. Applying it with `prune: true` restores every mutable setting. A `shopId` or `clientId`
   * this apply bound for the first time is immutable from then on, so it is stamped onto the snapshot's host.
   */
  readonly rollback_snapshot: ConvertConfigDocumentV1;
}

type CurrentState = Awaited<ReturnType<typeof readCurrentStateInTx>>;

/** The currency of the desired profile's one Cart Transform, if any enabled bundle block names it. */
function desiredTransformCurrency(desired: ConvertProfile): string | undefined {
  for (const block of desired.blocks) {
    if (
      block.enabled &&
      "cartTransformBundles" in block &&
      block.cartTransformBundles &&
      block.cartTransformBundles.length > 0 &&
      block.currencyCode !== undefined
    ) {
      return block.currencyCode;
    }
  }
  return undefined;
}

/** The one currency every current and desired progress bar shares, or undefined when there is none or several. */
function soleProgressBarCurrency(
  current: ConvertProfile,
  desired: ConvertProfile,
): string | undefined {
  const currencies = new Set(
    [...current.blocks, ...desired.blocks].flatMap((block) =>
      block.blockType === "smart_cart_progress_bar" ? [block.currencyCode] : [],
    ),
  );
  return currencies.size === 1 ? [...currencies][0] : undefined;
}

/**
 * Brings a block stored before H-1 up to the current schema so the snapshot validates: a monetary bundle block with
 * no currency takes the desired block's (else the fallback) currency, and a post-purchase step drops the bundles and
 * currency no Cart Transform ever ran on.
 */
function upgradeLegacyBlock(
  block: ProfileBlock,
  desired: ConvertProfile,
  fallbackCurrency: string | undefined,
): ProfileBlock {
  if (block.blockType === "post_purchase_funnel") {
    if (!block.steps.some((step) => "cartTransformBundles" in step || "currencyCode" in step)) {
      return block;
    }
    return {
      ...block,
      steps: block.steps.map((step) => {
        const {
          cartTransformBundles: _bundles,
          currencyCode: _currency,
          ...rest
        } = step as typeof step & { cartTransformBundles?: unknown; currencyCode?: unknown };
        return rest;
      }),
    };
  }
  if (
    !("cartTransformBundles" in block) ||
    block.currencyCode !== undefined ||
    !cartTransformBundlesHaveAmounts(block.cartTransformBundles)
  ) {
    return block;
  }
  const match = desired.blocks.find((candidate) => candidate.key === block.key);
  const currencyCode =
    (match && "currencyCode" in match ? match.currencyCode : undefined) ?? fallbackCurrency;
  return currencyCode === undefined ? block : { ...block, currencyCode };
}

/**
 * The pre-image, plus any host identity this apply binds for the first time (`shopId`, `clientId`, `shopDomain` and
 * the secret refs). Once bound they can never be cleared, so a snapshot without them could never be re-applied.
 * Legacy blocks are upgraded so the snapshot passes validation and can be re-applied; when they cannot be, the apply
 * fails closed with a `ConfigValidationError` rather than persist or return a snapshot that could never be applied.
 */
function rollbackSnapshotOf(state: CurrentState, desired: ConvertProfile): ConvertConfigDocumentV1 {
  const current = state.profile.host;
  const firstBound = (
    ["shopId", "clientId", "shopDomain", "secretSlotRef", "webhookSecretSlotRef"] as const
  ).filter((field) => current[field] === undefined && desired.host[field] !== undefined);
  const fallbackCurrency =
    desiredTransformCurrency(desired) ?? soleProgressBarCurrency(state.profile, desired);
  const snapshot = toConvertConfigV1({
    ...state.profile,
    host: {
      ...current,
      ...Object.fromEntries(firstBound.map((field) => [field, desired.host[field]])),
    },
    blocks: state.profile.blocks.map((block) =>
      upgradeLegacyBlock(block, desired, fallbackCurrency),
    ),
  });
  const check = validateConvertConfigV1(snapshot);
  if (!check.valid) {
    throw new ConfigValidationError([
      "the current config cannot produce a valid rollback snapshot, so this apply would not be reversible: " +
        "give every legacy bundle block with fixed or capped bundle prices a currencyCode (or migrate its " +
        "non-conforming fields) in a separate apply first, then retry",
      ...check.errors.map((error) => `rollback snapshot ${error}`),
    ]);
  }
  return snapshot;
}

/** Maps the legacy service errors onto typed `ConfigV1Error`s; anything else propagates unchanged. */
async function asConfigV1Errors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof TenantNotFoundError) {
      throw new ConfigV1Error("TENANT_NOT_FOUND", "tenant not found");
    }
    if (error instanceof ConfigValidationError) {
      throw new ConfigV1Error("VALIDATION_FAILED", "config is invalid", { errors: error.errors });
    }
    throw error;
  }
}

const txRole = (options: ServiceTxOptions) =>
  options.switchRole === undefined ? {} : { switchRole: options.switchRole };

export async function exportConfigV1(
  pool: pg.Pool,
  tenantId: string,
  options: ServiceTxOptions = {},
): Promise<ExportConfigV1Result> {
  return asConfigV1Errors(async () => {
    const exported = await exportProfile(pool, tenantId, options);
    const config = toConvertConfigV1(exported.profile);
    return {
      tenantId: exported.tenantId,
      version: exported.version,
      revision: configRevision(config),
      content_sha256: config.content_sha256,
      config,
    };
  });
}

/** A read-only plan against the tenant's current config. `prune` defaults to false. */
export async function diffConfigV1(
  pool: pg.Pool,
  tenantId: string,
  desiredInput: unknown,
  options: DiffConfigV1Options = {},
): Promise<ConvertConfigDiffPlan> {
  return asConfigV1Errors(() =>
    withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const state = await readCurrentStateInTx(client, tenantId, false);
        const plan = diffConvertConfigV1(toConvertConfigV1(state.profile), desiredInput, options);
        const bindingErrors = await hostBindingErrorsInTx(
          client,
          state,
          fromConvertConfigV1(plan.effective_desired),
        );
        if (bindingErrors.length > 0) throw new ConfigValidationError(bindingErrors);
        return plan;
      },
      { isolationLevel: "repeatable read", readOnly: true, ...txRole(options) },
    ),
  );
}

function parseOptional(
  raw: string | undefined,
  parse: (value: string) => string | null,
  message: string,
): string | undefined {
  if (raw === undefined) return undefined;
  const parsed = parse(raw);
  if (parsed === null) throw new ConfigV1Error("INVALID_PRECONDITION", message);
  return parsed;
}

export function parseIdempotencyKeyValue(raw: string): string | null {
  return IDEMPOTENCY_KEY_RE.test(raw) && scanForSecretsOrPii(raw).length === 0 ? raw : null;
}

export function computeConfigApplyRequestHash(input: {
  readonly expectedRevision?: string | null | undefined;
  readonly planHash?: string | null | undefined;
  readonly prune: boolean;
  readonly resources: unknown;
  readonly specifiedSections: readonly string[];
  readonly specifiedHostFields: readonly string[];
  readonly idempotencyFingerprint?: string | undefined;
}): string {
  return sha256Hex(
    canonicalCompactJson({
      expected_revision: input.expectedRevision ?? null,
      plan_hash: input.planHash ?? null,
      prune: input.prune,
      resources: input.resources,
      specified_sections: input.specifiedSections,
      // Field presence is part of the request: omitting `secret_slot_ref` keeps the current ref while an explicit
      // `null` clears it, so reusing a key across the two must conflict rather than replay.
      specified_host_fields: input.specifiedHostFields,
      ...(input.idempotencyFingerprint !== undefined
        ? { idempotency_fingerprint: input.idempotencyFingerprint }
        : {}),
    }),
  );
}

/**
 * The governed v1 apply. Dry-run by default; a live apply needs the reviewed `expectedRevision` and `planHash`,
 * locks the tenant row, persists through the same write path as `applyProfile`, and records an idempotency receipt
 * in the same transaction.
 */
export async function applyConfigV1(
  pool: pg.Pool,
  tenantId: string,
  desiredInput: unknown,
  options: ApplyConfigV1Options,
): Promise<ConfigApplyReceiptV1> {
  const dryRun = options.dryRun ?? true;
  const prune = options.prune ?? false;
  const overlay = options.overlay ?? null;
  const expectedRevision = parseOptional(
    options.expectedRevision,
    parseExpectedRevisionValue,
    "expected_revision must be cfg_<16 lowercase hex>",
  );
  const planHash = parseOptional(
    options.planHash,
    parsePlanHashValue,
    "plan_hash must be sha256:<64 lowercase hex>",
  );
  const idempotencyKey = parseOptional(
    options.idempotencyKey,
    parseIdempotencyKeyValue,
    "idempotency_key must be 1-128 visible ASCII characters",
  );
  if (!dryRun && (expectedRevision === undefined || planHash === undefined)) {
    throw new ConfigV1Error(
      "PRECONDITION_REQUIRED",
      "a live apply requires expected_revision and plan_hash",
    );
  }

  return asConfigV1Errors(async () => {
    const actor = validateActor(options.actor);
    const validation = validateConvertConfigV1(desiredInput, { overlay, partial: true });
    if (!validation.valid) {
      throw new ConfigV1Error("VALIDATION_FAILED", "desired config is invalid", {
        errors: validation.errors,
      });
    }
    const requestHash = computeConfigApplyRequestHash({
      expectedRevision: expectedRevision ?? null,
      planHash: planHash ?? null,
      prune,
      resources: validation.resources,
      specifiedSections: validation.specified_sections,
      specifiedHostFields: validation.specified_host_fields,
      idempotencyFingerprint: options.idempotencyFingerprint,
    });

    return withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const state = await readCurrentStateInTx(client, tenantId, !dryRun);
        const recordReceipt = !dryRun && idempotencyKey !== undefined;
        if (recordReceipt) {
          const prior = await client.query<{
            request_hash: string;
            receipt_json: ConfigApplyReceiptV1;
          }>(
            `select request_hash, receipt_json from convert.config_apply_receipts
             where workspace_id = $1 and idempotency_key = $2`,
            [tenantId, idempotencyKey],
          );
          const row = prior.rows[0];
          if (row) {
            if (row.request_hash !== requestHash) {
              throw new ConfigV1Error(
                "IDEMPOTENCY_CONFLICT",
                "idempotency_key was already used for a different request",
                { idempotency_key: idempotencyKey },
              );
            }
            return { ...row.receipt_json, idempotent_replay: true };
          }
        }

        const current = toConvertConfigV1(state.profile);
        const plan = diffConvertConfigV1(current, desiredInput, { overlay, prune });
        if (!dryRun && expectedRevision !== plan.base_revision) {
          throw new ConfigV1Error("REVISION_CONFLICT", "config changed since it was planned", {
            expected_revision: expectedRevision,
            actual_revision: plan.base_revision,
          });
        }
        if (!dryRun && planHash !== plan.plan_hash) {
          throw new ConfigV1Error("PLAN_HASH_MISMATCH", "plan_hash does not match this plan", {
            expected_plan_hash: planHash,
            actual_plan_hash: plan.plan_hash,
          });
        }

        options.validatePlan?.(plan);

        const desiredProfile = fromConvertConfigV1(plan.effective_desired);
        // Before any write or host reconciliation: an apply that cannot be rolled back must not happen.
        const rollbackSnapshot = rollbackSnapshotOf(state, desiredProfile);
        const result = await persistProfileInTx(client, state, desiredProfile, {
          actor,
          dryRun,
          beforeCommit: options.beforeCommit,
        });
        const receipt: ConfigApplyReceiptV1 = {
          schema: CONVERT_CONFIG_SCHEMA_ID,
          schema_version: CONVERT_CONFIG_SCHEMA_VERSION,
          adapted_from: plan.adapted_from,
          tenant_id: state.tenant.tenant_id,
          dry_run: dryRun,
          applied: result.applied,
          idempotent_replay: false,
          idempotency_key: idempotencyKey ?? null,
          version: result.version,
          revision: plan.desired_revision,
          before_revision: plan.base_revision,
          after_revision: plan.desired_revision,
          content_sha256: plan.effective_desired.content_sha256,
          plan,
          config: plan.effective_desired,
          rollback_snapshot: rollbackSnapshot,
        };
        if (recordReceipt) {
          await client.query(
            `insert into convert.config_apply_receipts
               (workspace_id, idempotency_key, request_hash, plan_hash, before_revision, after_revision, actor, receipt_json)
             values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
            [
              tenantId,
              idempotencyKey,
              requestHash,
              plan.plan_hash,
              plan.base_revision,
              plan.desired_revision,
              actor,
              JSON.stringify(receipt),
            ],
          );
        }
        return receipt;
      },
      {
        ...(dryRun ? { isolationLevel: "repeatable read" as const, readOnly: true } : {}),
        ...txRole(options),
      },
    );
  });
}
