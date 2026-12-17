import {
  PromoPlacementSchema,
  scanForSecretsOrPii,
  type ProfileExperiment,
} from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { assignExperimentBucket } from "@archwayai/convert-rules-engine";
import { Hono } from "hono";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { TenantIdSchema } from "../contract.ts";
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

interface PromoRow {
  readonly key: string;
  readonly kind: "promo_bar" | "promo_overlay";
  readonly enabled: boolean;
  readonly config_json: Record<string, unknown>;
}

interface ExperimentRow {
  readonly key: string;
  readonly status: ProfileExperiment["status"];
  readonly variants_json: ProfileExperiment["variants"];
  readonly winner_variant_key: string | null;
}

interface SnapshotQueryRow {
  readonly active: boolean;
  readonly promos: PromoRow[];
  readonly experiments: ExperimentRow[];
}

function resolvePromoExperiment(
  experimentKey: string | undefined,
  experiments: ReadonlyMap<string, ExperimentRow>,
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
    const assignment = assignExperimentBucket({
      tenantSecret,
      tenantId,
      subjectToken,
      experiment: {
        experimentId: row.key,
        status: row.status,
        variants: row.variants_json,
      },
    });
    if (!assignment.assigned || assignment.isHoldout) return { show: false };
    return {
      show: true,
      experiment: { experimentId: row.key, variantKey: assignment.variantKey },
    };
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
    readonly experiments: ReadonlyMap<string, ExperimentRow>;
  },
): StorefrontPromo | null {
  const parsed = PromoPlacementSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.enabled) return null;
  const placement = parsed.data;

  const expDecision = resolvePromoExperiment(
    placement.experimentKey,
    options.experiments,
    options.tenantId,
    options.subjectToken,
    options.tenantSecret,
  );
  if (!expDecision.show) return null;

  let projected: StorefrontPromo;
  if (placement.kind === "promo_bar") {
    const { kind: _kind, experimentKey: _ek, countdown, ...rest } = placement;
    projected = {
      kind: "promo_bar",
      config: {
        ...rest,
        ...(expDecision.experiment ? { experiment: expDecision.experiment } : {}),
      },
      ...(countdown ? { countdown } : {}),
    };
  } else {
    const { kind: _kind, experimentKey: _ek, leadCapture, ...rest } = placement;
    let publicLeadCapture: StorefrontPromoOverlayLeadCapture | undefined;
    if (leadCapture) {
      const { campaignsWebhookSlotRef: _secretRef, ...safeLead } = leadCapture;
      publicLeadCapture = safeLead;
    }
    projected = {
      kind: "promo_overlay",
      config: {
        ...rest,
        ...(publicLeadCapture ? { leadCapture: publicLeadCapture } : {}),
        ...(expDecision.experiment ? { experiment: expDecision.experiment } : {}),
      },
    };
  }

  // Defense in depth: never serve a promo carrying secrets or PII over the storefront endpoint.
  if (scanForSecretsOrPii(projected).length > 0) return null;
  return projected;
}

const NO_STORE = { "cache-control": "private, no-store" } as const;

export function promosRoutes(deps: ApiDeps) {
  const app = new Hono();
  app.post("/", async (c) => {
    // Fail closed unless an explicit storefront session resolver authenticates the caller.
    if (!deps.resolveStorefrontSession) return c.json({ error: "unauthorized" }, 401);
    const headers = [c.req.header("x-tenant-id"), c.req.header("x-archway-tenant-id")].filter(
      (id): id is string => id !== undefined,
    );
    const session = await deps.resolveStorefrontSession(c.req.raw);
    const tenant = TenantIdSchema.safeParse(session?.tenantId);
    if (!tenant.success) return c.json({ error: "unauthorized" }, 401);
    const tenantId = tenant.data;
    if (headers.some((id) => id.toLowerCase() !== tenantId)) {
      return c.json({ error: "forbidden" }, 403);
    }

    const text = await c.req.text();
    const raw = text.trim() === "" ? { ok: true as const, value: {} } : parseJsonBody(text);
    const parsed = PromosRequestSchema.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const { subjectToken, kind } = parsed.data;

    const snapshot = await withTenantTransaction(
      deps.pool,
      tenantId,
      async (client) => {
        const res = await client.query<SnapshotQueryRow>(
          `with tenant_state as (
             select (status = 'active') as active
             from convert.tenants
             where tenant_id = $1
           ),
           active_promos as (
             select p.key, p.kind, p.enabled, p.config_json
             from convert.promo_placements p
             where (select coalesce(bool_or(active), false) from tenant_state)
               and p.tenant_id = $1
               and p.enabled
               and ($2::text is null or p.kind = $2)
             order by p.key asc
           ),
           exp_keys as (
             select distinct config_json->>'experimentKey' as key
             from active_promos
             where config_json ? 'experimentKey'
           ),
           exps as (
             select key, status, variants_json, winner_variant_key
             from convert.experiments
             where tenant_id = $1 and key in (select key from exp_keys)
           )
           select
             (select coalesce(bool_or(active), false) from tenant_state) as active,
             coalesce((select jsonb_agg(to_jsonb(active_promos) order by key asc) from active_promos), '[]'::jsonb) as promos,
             coalesce((select jsonb_agg(to_jsonb(exps)) from exps), '[]'::jsonb) as experiments`,
          [tenantId, kind ?? null],
        );
        return res.rows[0] ?? null;
      },
      { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1000 },
    );

    if (!snapshot || !snapshot.active) {
      return c.json({ promos: [] }, 200, NO_STORE);
    }

    const experiments = new Map(snapshot.experiments.map((row) => [row.key, row]));
    const tenantSecret = deps.subjectHashKey.reveal();
    const promos = snapshot.promos.flatMap((row) => {
      const merged = {
        ...row.config_json,
        key: row.key,
        kind: row.kind,
        enabled: row.enabled,
      };
      const projected = projectPromoPlacement(merged, {
        tenantId,
        subjectToken,
        tenantSecret,
        experiments,
      });
      return projected ? [projected] : [];
    });

    return c.json({ promos }, 200, NO_STORE);
  });
  return app;
}
