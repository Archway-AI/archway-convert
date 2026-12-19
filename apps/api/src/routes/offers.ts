import {
  evaluateRuleset,
  type CopurchaseEdge,
  type EvaluationContext,
  type Ruleset,
} from "@archwayai/convert-rules-engine";
import {
  liveEdges,
  loadActiveWorkspace,
  needsCopurchaseEdges,
  readConsistently,
  readLiveEdgesCoalesced,
  sameRevision,
  withSnapshotCache,
  type SnapshotDeps,
} from "../cache.ts";
import { Hono } from "hono";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { EvaluationContextSchema, KeySchema, TenantIdSchema } from "../contract.ts";
import { catalogNeeds, hydrateCatalog, withHostInventory } from "../offer-catalog.ts";
import { resolveOfferBinding } from "../offer-binding.ts";
import { parseJsonBody } from "../json.ts";

const NO_STORE = { "cache-control": "private, no-store" } as const;

const OFFERS_STATEMENT_TIMEOUT_MS = 1000;

const OffersRequest = z.strictObject({ rulesetId: KeySchema, context: EvaluationContextSchema });

export function offersRoutes(options: ApiDeps & SnapshotDeps) {
  const deps = withSnapshotCache(options);
  const app = new Hono();
  app.post("/", async (c) => {
    // Fail closed unless an explicit storefront session resolver authenticates the caller.
    if (!deps.resolveStorefrontSession) return c.json({ error: "unauthorized" }, 401, NO_STORE);
    const headers = [c.req.header("x-tenant-id"), c.req.header("x-archway-tenant-id")].filter(
      (id): id is string => id !== undefined,
    );
    const session = await deps.resolveStorefrontSession(c.req.raw);
    const tenant = TenantIdSchema.safeParse(session?.tenantId);
    if (!tenant.success) return c.json({ error: "unauthorized" }, 401, NO_STORE);
    const tenantId = tenant.data;
    if (headers.some((id) => id.toLowerCase() !== tenantId))
      return c.json({ error: "forbidden" }, 403, NO_STORE);
    const limited = deps.checkTenantRateLimit?.(c, "/v1/offers", tenantId);
    if (limited) return limited;
    const raw = parseJsonBody(await c.req.text());
    const parsed = OffersRequest.safeParse(raw.ok ? raw.value : null);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400, NO_STORE);
    // Shopper-supplied catalog data is never trusted: inventory and availability come from the host only.
    const { catalog: _ignoredCatalog, ...safeContext } = parsed.data.context;
    const { rulesetId } = parsed.data;
    const context = safeContext;
    const productIds = [...new Set(context.cart.lines.map((line) => line.productId))];
    const workspace = await loadActiveWorkspace(
      deps.pool,
      tenantId,
      deps.snapshotCache,
      deps.telemetry,
      { statementTimeoutMs: OFFERS_STATEMENT_TIMEOUT_MS },
    );
    let ruleset = workspace?.rulesetsByKey[rulesetId];
    if (!workspace || !ruleset) return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);
    const evaluate = async (active: Ruleset, copurchaseEdges: readonly CopurchaseEdge[]) => {
      const catalog = await hydrateCatalog(
        deps.hostPort,
        tenantId,
        catalogNeeds(active, context.cart.lines),
      );
      const evaluation: Omit<EvaluationContext, "copurchaseEdges"> = {
        ...context,
        cart: { ...context.cart, lines: withHostInventory(context.cart.lines, catalog) },
        ...(catalog.length > 0 ? { catalog } : {}),
        nowIso: (deps.now?.() ?? new Date()).toISOString(),
      };
      return {
        evaluation,
        result: evaluateRuleset(active, { ...evaluation, copurchaseEdges }),
      };
    };
    // Edges are read only when the edgeless result shows a co-purchase rule or fallback would consume them.
    const edgeless = await evaluate(ruleset, []);
    let result = edgeless.result;
    if (productIds.length > 0 && needsCopurchaseEdges(ruleset, result)) {
      const live = await readLiveEdgesCoalesced(
        deps.pool,
        tenantId,
        productIds,
        deps.snapshotCache,
        OFFERS_STATEMENT_TIMEOUT_MS,
      );
      // The edges' own statement saw the tenant row: a pause since the workspace probe fails closed.
      if (live.tenant?.status !== "active")
        return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);
      if (sameRevision(workspace, live.tenant)) {
        result = evaluateRuleset(ruleset, { ...edgeless.evaluation, copurchaseEdges: live.edges });
      } else {
        // The configuration changed between the two reads: re-read both in one snapshot so the ruleset and its edges
        // come from a state that actually existed.
        const consistent = await readConsistently(
          deps.pool,
          tenantId,
          deps.snapshotCache,
          deps.telemetry,
          OFFERS_STATEMENT_TIMEOUT_MS,
          async (client, fresh) => {
            const current = fresh.rulesetsByKey[rulesetId];
            return current ? liveEdges(client, tenantId, productIds, [current]) : [];
          },
        );
        ruleset = consistent?.workspace.rulesetsByKey[rulesetId];
        if (!consistent || !ruleset) return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);
        result = (await evaluate(ruleset, consistent.data)).result;
      }
    }
    const active = ruleset;
    const { candidates: ranked, matchedRuleIds } = result;
    const candidates = ranked.flatMap((candidate) => {
      const resolved = resolveOfferBinding(
        context.cart.lines,
        candidate,
        undefined,
        active,
        context.triggerLineId,
      );
      return resolved ? [{ ...candidate, ...resolved }] : [];
    });
    const effectiveCopy = candidates.find((candidate) => candidate.copyOverride)?.copyOverride;
    return c.json(
      {
        rulesetId,
        candidates,
        matchedRuleIds,
        ...(effectiveCopy ? { copyOverride: effectiveCopy } : {}),
      },
      200,
      NO_STORE,
    );
  });
  return app;
}
