import { withTenantTransaction } from "@archwayai/convert-db";
import {
  evaluateRuleset,
  type Ruleset,
  type CopurchaseEdge,
} from "@archwayai/convert-rules-engine";
import { Hono } from "hono";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { EvaluationContextSchema, KeySchema, TenantIdSchema } from "../contract.ts";
import { resolveOfferBinding } from "../offer-binding.ts";
import { parseJsonBody } from "../json.ts";

const OffersRequest = z.strictObject({ rulesetId: KeySchema, context: EvaluationContextSchema });

export function offersRoutes(deps: ApiDeps) {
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
    if (headers.some((id) => id.toLowerCase() !== tenantId))
      return c.json({ error: "forbidden" }, 403);
    const raw = parseJsonBody(await c.req.text());
    const parsed = OffersRequest.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const { rulesetId, context } = parsed.data;
    const productIds = [...new Set(context.cart.lines.map((line) => line.productId))];
    const snapshot = await withTenantTransaction(
      deps.pool,
      tenantId,
      async (client) => {
        const res = await client.query<{ ruleset: Ruleset | null; edges: CopurchaseEdge[] }>(
          `with rs as (
             select definition_json
             from convert.rulesets
             join convert.tenants using (tenant_id)
             where tenant_id = $1 and status = 'active' and key = $2 and enabled
           ),
           ed as (
             select source_product_id as "sourceProductId",
                    target_product_id as "targetProductId",
                    target_variant_id as "targetVariantId",
                    cooccurrence_count as "cooccurrenceCount",
                    support, confidence, lift
             from convert.copurchase_edges
             where tenant_id = $1
               and exists (select 1 from rs)
               and cardinality($3::text[]) > 0
               and source_product_id = any($3::text[])
             order by confidence desc, cooccurrence_count desc, target_variant_id asc
             limit 200
           )
           select
             (select definition_json from rs limit 1) as ruleset,
             coalesce((select jsonb_agg(to_jsonb(ed) order by confidence desc, "cooccurrenceCount" desc, "targetVariantId" asc) from ed), '[]'::jsonb) as edges`,
          [tenantId, rulesetId, productIds],
        );
        const row = res.rows[0];
        if (!row?.ruleset) return null;
        return { ruleset: row.ruleset, edges: row.edges };
      },
      { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1000 },
    );
    if (!snapshot) return c.json({ error: "ruleset_not_found" }, 404);
    const { candidates: ranked, matchedRuleIds } = evaluateRuleset(snapshot.ruleset, {
      ...context,
      nowIso: (deps.now?.() ?? new Date()).toISOString(),
      copurchaseEdges: snapshot.edges,
    });
    const candidates = ranked.flatMap((candidate) => {
      const resolved = resolveOfferBinding(
        context.cart.lines,
        candidate,
        undefined,
        snapshot.ruleset,
        context.triggerLineId,
      );
      return resolved ? [{ ...candidate, ...resolved }] : [];
    });
    const effectiveCopy = candidates.find((candidate) => candidate.copyOverride)?.copyOverride;
    return c.json({
      rulesetId,
      candidates,
      matchedRuleIds,
      ...(effectiveCopy ? { copyOverride: effectiveCopy } : {}),
    });
  });
  return app;
}
