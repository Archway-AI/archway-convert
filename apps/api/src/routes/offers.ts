import { withTenantTransaction } from "@archwayai/convert-db";
import { evaluateRuleset } from "@archwayai/convert-rules-engine";
import { activeWorkspace, liveEdges, withSnapshotCache, type SnapshotDeps } from "../cache.ts";
import { Hono } from "hono";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { EvaluationContextSchema, KeySchema, TenantIdSchema } from "../contract.ts";
import { catalogNeeds, hydrateCatalog, withHostInventory } from "../offer-catalog.ts";
import { resolveOfferBinding } from "../offer-binding.ts";
import { parseJsonBody } from "../json.ts";

const NO_STORE = { "cache-control": "private, no-store" } as const;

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
    const snapshot = await withTenantTransaction(
      deps.pool,
      tenantId,
      async (client) => {
        const workspace = await activeWorkspace(
          client,
          tenantId,
          deps.snapshotCache,
          deps.telemetry,
        );
        const ruleset = workspace?.rulesetsByKey[rulesetId];
        if (!ruleset) return null;
        return { ruleset, edges: await liveEdges(client, tenantId, productIds, [ruleset]) };
      },
      { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 1000 },
    );
    if (!snapshot) return c.json({ error: "ruleset_not_found" }, 404, NO_STORE);
    const catalog = await hydrateCatalog(
      deps.hostPort,
      tenantId,
      catalogNeeds(snapshot.ruleset, context.cart.lines),
    );
    const { candidates: ranked, matchedRuleIds } = evaluateRuleset(snapshot.ruleset, {
      ...context,
      cart: { ...context.cart, lines: withHostInventory(context.cart.lines, catalog) },
      ...(catalog.length > 0 ? { catalog } : {}),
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
