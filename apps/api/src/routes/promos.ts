import { activeWorkspace, withSnapshotCache, type SnapshotDeps } from "../cache.ts";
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

interface ExperimentRow {
  readonly key: string;
  readonly status: ProfileExperiment["status"];
  readonly variants_json: ProfileExperiment["variants"];
  readonly winner_variant_key: string | null;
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

export function promosRoutes(options: ApiDeps & SnapshotDeps) {
  const deps = withSnapshotCache(options);
  // Only static public definitions are reusable. Weak keys tie their lifetime
  // to the workspace and leave experiment assignment on the request path.
  const staticPromos = new WeakMap<object, StorefrontPromo | null>();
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
      (client) => activeWorkspace(client, tenantId, deps.snapshotCache),
      { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1000 },
    );

    if (!snapshot) {
      return c.json({ promos: [] }, 200, NO_STORE);
    }

    const experiments = new Map(snapshot.experiments.map((row) => [row.key, row]));
    const tenantSecret = deps.subjectHashKey.reveal();
    const promos = snapshot.promos.flatMap((row) => {
      if (kind && row.kind !== kind) return [];
      const cached = staticPromos.get(row);
      if (cached !== undefined) return cached ? [cached] : [];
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
      if (!("experimentKey" in row.config_json)) staticPromos.set(row, projected);
      return projected ? [projected] : [];
    });

    return c.json({ promos }, 200, NO_STORE);
  });
  return app;
}
