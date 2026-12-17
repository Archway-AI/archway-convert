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
import { parseJsonBody } from "../json.ts";

const OffersRequest = z.strictObject({ rulesetId: KeySchema, context: EvaluationContextSchema });

export function offersRoutes(deps: ApiDeps) {
  const app = new Hono();
  app.post("/", async (c) => {
    const headers = [c.req.header("x-tenant-id"), c.req.header("x-archway-tenant-id")].filter(
      (id): id is string => id !== undefined,
    );
    const session = await deps.resolveStorefrontSession?.(c.req.raw);
    const tenant = TenantIdSchema.safeParse(
      deps.resolveStorefrontSession ? session?.tenantId : headers[0],
    );
    if (!tenant.success) return c.json({ error: "unauthorized" }, 401);
    const tenantId = tenant.data;
    if (headers.some((id) => id.toLowerCase() !== tenantId))
      return c.json({ error: "forbidden" }, 403);
    const raw = parseJsonBody(await c.req.text());
    const parsed = OffersRequest.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const { rulesetId, context } = parsed.data;
    const snapshot = await withTenantTransaction(deps.pool, tenantId, async (client) => {
      const {
        rows: [row],
      } = await client.query<{ definition_json: Ruleset }>(
        `select definition_json from convert.rulesets join convert.tenants using(tenant_id)
         where tenant_id=$1 and status='active' and key=$2 and enabled`,
        [tenantId, rulesetId],
      );
      if (!row) return null;
      const { rows: edges } = await client.query<CopurchaseEdge>(
        `select source_product_id as "sourceProductId", target_product_id as "targetProductId",
         target_variant_id as "targetVariantId", cooccurrence_count as "cooccurrenceCount", support,confidence,lift
         from convert.copurchase_edges where tenant_id=$1 and source_product_id=any($2::text[])
         order by confidence desc, cooccurrence_count desc,target_variant_id`,
        [tenantId, context.cart.lines.map((line) => line.productId)],
      );
      return { ruleset: row.definition_json, edges };
    });
    if (!snapshot) return c.json({ error: "ruleset_not_found" }, 404);
    const { candidates, matchedRuleIds } = evaluateRuleset(snapshot.ruleset, {
      ...context,
      copurchaseEdges: snapshot.edges,
    });
    return c.json({ rulesetId, candidates, matchedRuleIds });
  });
  return app;
}
