import {
  loadActiveWorkspace,
  withSnapshotCache,
  type ExperimentRow,
  type SnapshotDeps,
  type WorkspaceSnapshot,
} from "../cache.ts";
import {
  isKnownCurrencyCode,
  PROMO_IMPRESSION_SURFACE,
  PromoPlacementSchema,
  scanForSecretsOrPii,
  type ProfileExperiment,
} from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { hashCartToken, recordExposure } from "@archwayai/convert-host";
import {
  computeBucket,
  computeExposureHash,
  validateExperimentVariants,
} from "@archwayai/convert-rules-engine";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { ApiDeps, StorefrontSession } from "../app.ts";
import { KeySchema, TenantIdSchema } from "../contract.ts";
import { parseJsonBody } from "../json.ts";

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export const PromosRequestSchema = z.strictObject({
  subjectToken: z
    .string()
    .min(1)
    .max(256)
    .refine((v) => v.trim().length > 0 && !CONTROL_CHARS_RE.test(v))
    .optional(),
  kind: z.enum(["promo_bar", "promo_overlay"]).optional(),
});

export type PromosRequest = z.output<typeof PromosRequestSchema>;

type PromoPlacement = z.output<typeof PromoPlacementSchema>;
type PromoBarPlacement = Extract<PromoPlacement, { kind: "promo_bar" }>;
type PromoOverlayPlacement = Extract<PromoPlacement, { kind: "promo_overlay" }>;

export interface StorefrontPromoExperiment {
  readonly experimentId: string;
  readonly variantKey: string;
}

export type StorefrontPromoBarConfig = Omit<
  PromoBarPlacement,
  "kind" | "experimentKey" | "countdown"
> & {
  readonly experiment?: StorefrontPromoExperiment | undefined;
};

export type StorefrontPromoOverlayLeadCapture = Omit<
  NonNullable<PromoOverlayPlacement["leadCapture"]>,
  "campaignsWebhookSlotRef"
>;

export type StorefrontPromoOverlayConfig = Omit<
  PromoOverlayPlacement,
  "kind" | "experimentKey" | "leadCapture"
> & {
  readonly leadCapture?: StorefrontPromoOverlayLeadCapture | undefined;
  readonly experiment?: StorefrontPromoExperiment | undefined;
};

export type StorefrontPromo =
  | {
      readonly kind: "promo_bar";
      readonly config: StorefrontPromoBarConfig;
      readonly countdown?: NonNullable<PromoBarPlacement["countdown"]> | undefined;
    }
  | {
      readonly kind: "promo_overlay";
      readonly config: StorefrontPromoOverlayConfig;
    };

export interface PromoExperimentRow {
  readonly key: string;
  readonly status: ProfileExperiment["status"];
  readonly variants_json: ProfileExperiment["variants"];
  readonly winner_variant_key: string | null;
}

const experimentMaps = new WeakMap<WorkspaceSnapshot, ReadonlyMap<string, ExperimentRow>>();
const validatedExperimentRows = new WeakSet<PromoExperimentRow>();

interface PreparedPromo {
  readonly base: StorefrontPromo;
  readonly experimentKey: string | undefined;
}

const preparedPromos = new WeakMap<object, PreparedPromo | null>();

function preparePromoBase(raw: unknown): PreparedPromo | null {
  const parsed = PromoPlacementSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.enabled) return null;
  const placement = parsed.data;
  let base: StorefrontPromo;
  if (placement.kind === "promo_bar") {
    const { kind: _kind, experimentKey: _ek, countdown, ...rest } = placement;
    base = {
      kind: "promo_bar",
      config: { ...rest },
      ...(countdown ? { countdown } : {}),
    };
  } else {
    const { kind: _kind, experimentKey: _ek, leadCapture, incentive, ...rest } = placement;
    let publicLeadCapture: StorefrontPromoOverlayLeadCapture | undefined;
    if (leadCapture) {
      const { campaignsWebhookSlotRef: _secretRef, ...safeLead } = leadCapture;
      publicLeadCapture = safeLead;
    }
    base = {
      kind: "promo_overlay",
      config: {
        ...rest,
        // A lead-gated reward is revealed only by `POST /v1/promos/leads` after a relayed submission.
        ...(publicLeadCapture
          ? { leadCapture: publicLeadCapture }
          : incentive
            ? { incentive }
            : {}),
      },
    };
  }
  // Defense in depth: never serve a promo carrying secrets or PII over the storefront endpoint.
  if (scanForSecretsOrPii(base).length > 0) return null;
  return { base, experimentKey: placement.experimentKey };
}

function attachExperiment(
  base: StorefrontPromo,
  experiment: StorefrontPromoExperiment | undefined,
): StorefrontPromo {
  if (!experiment) return base;
  if (base.kind === "promo_bar") {
    return {
      kind: "promo_bar",
      config: { ...base.config, experiment },
      ...(base.countdown ? { countdown: base.countdown } : {}),
    };
  }
  return {
    kind: "promo_overlay",
    config: { ...base.config, experiment },
  };
}

/** Built once per immutable snapshot rather than once per request. */
function experimentMapOf(snapshot: WorkspaceSnapshot): ReadonlyMap<string, ExperimentRow> {
  let experiments = experimentMaps.get(snapshot);
  if (!experiments) {
    experiments = new Map(snapshot.experiments.map((row) => [row.key, row]));
    experimentMaps.set(snapshot, experiments);
  }
  return experiments;
}

function resolvePromoExperiment(
  experimentKey: string | undefined,
  experiments: ReadonlyMap<string, PromoExperimentRow>,
  tenantId: string,
  subjectToken: string | undefined,
  tenantSecret: string,
): { readonly show: boolean; readonly experiment?: StorefrontPromoExperiment } {
  if (experimentKey === undefined) return { show: true };
  const row = experiments.get(experimentKey);
  if (!row) return { show: false };

  if (row.status === "running") {
    // Never bypass an active holdout when no visitor/cart subject token was provided.
    if (subjectToken === undefined) return { show: false };
    if (!validatedExperimentRows.has(row)) {
      const variantErrors = validateExperimentVariants(row.variants_json);
      if (variantErrors.length > 0) {
        throw new Error(`Invalid experiment variants (${row.key}): ${variantErrors.join("; ")}`);
      }
      if (
        Object.isFrozen(row) &&
        Object.isFrozen(row.variants_json) &&
        row.variants_json.every((variant) => Object.isFrozen(variant))
      ) {
        validatedExperimentRows.add(row);
      }
    }
    const bucket = computeBucket(tenantSecret, tenantId, row.key, subjectToken);
    let cursor = 0;
    for (const variant of row.variants_json) {
      cursor += variant.weight;
      if (bucket < cursor) {
        if (variant.isHoldout) return { show: false };
        return {
          show: true,
          experiment: { experimentId: row.key, variantKey: variant.variantKey },
        };
      }
    }
    return { show: false };
  }

  if (row.status === "concluded") {
    const winner = row.variants_json.find((v) => v.variantKey === row.winner_variant_key);
    return { show: winner !== undefined && !winner.isHoldout };
  }

  return { show: true };
}

/**
 * Projects a stored PromoPlacement into browser-safe @archwayai/convert-sdk config:
 * strips server-only webhook slot refs, splits promo_bar.countdown, and resolves experimentKey.
 */
export function projectPromoPlacement(
  raw: unknown,
  options: {
    readonly tenantId: string;
    readonly subjectToken?: string | undefined;
    readonly tenantSecret: string;
    readonly experiments: ReadonlyMap<string, PromoExperimentRow>;
  },
): StorefrontPromo | null {
  const prepared = preparePromoBase(raw);
  if (!prepared) return null;

  const expDecision = resolvePromoExperiment(
    prepared.experimentKey,
    options.experiments,
    options.tenantId,
    options.subjectToken,
    options.tenantSecret,
  );
  if (!expDecision.show) return null;
  if (expDecision.experiment && scanForSecretsOrPii(expDecision.experiment).length > 0) return null;
  return attachExperiment(prepared.base, expDecision.experiment);
}

const NO_STORE = { "cache-control": "private, no-store" } as const;

const ImpressionSchema = z.strictObject({
  key: KeySchema,
  experimentId: KeySchema,
  variantKey: KeySchema,
});

const CartSchema = z.object({
  token: PromosRequestSchema.shape.subjectToken.unwrap(),
  currencyCode: z.string().refine(isKnownCurrencyCode),
  subtotalCents: z.number().int().nonnegative(),
});

type PromoEnv = { Variables: { storefront: StorefrontSession } };

export function promosRoutes(options: ApiDeps & SnapshotDeps) {
  const deps = withSnapshotCache(options);
  const app = new Hono<PromoEnv>();
  const authenticate: MiddlewareHandler<PromoEnv> = async (c, next) => {
    // Fail closed unless an explicit storefront session resolver authenticates the caller.
    if (!deps.resolveStorefrontSession) return c.json({ error: "unauthorized" }, 401, NO_STORE);
    const headers = [c.req.header("x-tenant-id"), c.req.header("x-archway-tenant-id")].filter(
      (id): id is string => id !== undefined,
    );
    const session = await deps.resolveStorefrontSession(c.req.raw);
    const tenant = TenantIdSchema.safeParse(session?.tenantId);
    if (!tenant.success) return c.json({ error: "unauthorized" }, 401, NO_STORE);
    const tenantId = tenant.data;
    if (headers.some((id) => id.toLowerCase() !== tenantId)) {
      return c.json({ error: "forbidden" }, 403, NO_STORE);
    }

    c.set("storefront", { tenantId, promoCart: session?.promoCart, subject: session?.subject });
    return next();
  };

  app.post("/impression", authenticate, async (c) => {
    const { tenantId, promoCart } = c.get("storefront");
    const limited = deps.checkTenantRateLimit?.(c, "/v1/promos/impression", tenantId);
    if (limited) return limited;
    const cart = CartSchema.safeParse(promoCart);
    if (!cart.success) return c.json({ error: "cart_required" }, 403, NO_STORE);
    const raw = parseJsonBody(await c.req.text());
    const claim = ImpressionSchema.safeParse(raw.ok ? raw.value : null);
    if (!claim.success) return c.json({ error: "invalid_request" }, 400, NO_STORE);
    const { key, experimentId, variantKey } = claim.data;
    const { token, currencyCode, subtotalCents } = cart.data;
    const result = await withTenantTransaction(
      deps.pool,
      tenantId,
      async (client) => {
        // Match applyProfile's lock order before touching placements or experiments.
        const tenant = await client.query(
          "select 1 from convert.tenants where tenant_id=$1 and status='active' for share",
          [tenantId],
        );
        if (!tenant.rowCount) return null;

        const { rows } = await client.query<
          PromoExperimentRow & {
            promo: WorkspaceSnapshot["promos"][number];
            experiment_id: string;
            surface: string;
            slot: string;
          }
        >(
          `select to_jsonb(p) as promo, e.key, e.status, e.variants_json, e.winner_variant_key,
                e.experiment_id, e.surface, e.slot
         from convert.promo_placements p
         join convert.experiments e on e.tenant_id=p.tenant_id and e.key=p.config_json->>'experimentKey'
         where p.tenant_id=$1 and p.key=$2 and p.enabled
           and e.key=$3 and e.status='running' and e.surface=$4
         for share of p,e`,
          [tenantId, key, experimentId, PROMO_IMPRESSION_SURFACE],
        );
        const row = rows[0];
        if (!row) return null;
        const { kind, enabled, config_json } = row.promo;
        const tenantSecret = deps.subjectHashKey.reveal();
        const promo = projectPromoPlacement(
          { ...config_json, key, kind, enabled },
          {
            tenantId,
            tenantSecret,
            subjectToken: token,
            experiments: new Map([[row.key, row]]),
          },
        );
        if (promo?.config.experiment?.variantKey !== variantKey) return null;
        return recordExposure(client, tenantId, {
          experimentKey: row.key,
          experimentId: row.experiment_id,
          variantKey,
          isHoldout: false,
          exposureHash: computeExposureHash(tenantSecret, tenantId, row.key, token),
          cartTokenHash: hashCartToken(deps.subjectHashKey, tenantId, token),
          orderId: null,
          surface: row.surface,
          slot: row.slot,
          currencyCode,
          subtotalCents,
        });
      },
      { lockTimeoutMs: 500, statementTimeoutMs: 1000 },
    );
    if (result === null) return c.json({ error: "ineligible_promo" }, 409, NO_STORE);
    return c.json({ recorded: result }, 200, NO_STORE);
  });

  app.post("/", authenticate, async (c) => {
    const { tenantId, subject } = c.get("storefront");
    const limited = deps.checkTenantRateLimit?.(c, "/v1/promos", tenantId);
    if (limited) return limited;
    const text = await c.req.text();
    const raw = text.trim() === "" ? { ok: true as const, value: {} } : parseJsonBody(text);
    const parsed = PromosRequestSchema.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400, NO_STORE);
    const subjectToken = subject ?? parsed.data.subjectToken;
    const { kind } = parsed.data;

    const snapshot = await loadActiveWorkspace(
      deps.pool,
      tenantId,
      deps.snapshotCache,
      deps.telemetry,
      { statementTimeoutMs: 1000 },
    );

    if (!snapshot) {
      return c.json({ promos: [] }, 200, NO_STORE);
    }

    const experiments = experimentMapOf(snapshot);
    const tenantSecret = deps.subjectHashKey.reveal();
    const promos = snapshot.promos.flatMap((row) => {
      if (kind && row.kind !== kind) return [];
      let prepared = preparedPromos.get(row);
      if (prepared === undefined) {
        prepared = preparePromoBase({
          ...row.config_json,
          key: row.key,
          kind: row.kind,
          enabled: row.enabled,
        });
        preparedPromos.set(row, prepared);
      }
      if (prepared === null) return [];
      if (prepared.experimentKey === undefined) return [prepared.base];
      const expDecision = resolvePromoExperiment(
        prepared.experimentKey,
        experiments,
        tenantId,
        subjectToken,
        tenantSecret,
      );
      if (!expDecision.show) return [];
      return [attachExperiment(prepared.base, expDecision.experiment)];
    });

    return c.json({ promos }, 200, NO_STORE);
  });
  return app;
}
