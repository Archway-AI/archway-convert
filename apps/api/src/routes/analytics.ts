import { SampleSizeSchema } from "@archwayai/convert-config";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import { computeSampleSizeWasm, getSharedConvertKernelWasm } from "@archwayai/convert-rules-engine";
import { Hono, type Handler } from "hono";
import type pg from "pg";
import { canAdminTenant, withDefaultAdminTenant, type AdminEnv } from "../admin-auth.ts";
import {
  getSurveysSummary,
  loadAnalyticsOverview,
  presentAnalyticsOverview,
  WindowSchema,
  type WindowQuery,
} from "../growth-reads.ts";

export function analyticsRoutes(pool: pg.Pool) {
  const app = new Hono<AdminEnv>();
  const getKernel = getSharedConvertKernelWasm;
  app.post("/analytics/sample-size", async (c) => {
    const parsed = SampleSizeSchema.safeParse(
      withDefaultAdminTenant(c.var.admin, await c.req.json<unknown>().catch(() => null)),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    if (!canAdminTenant(c.var.admin, parsed.data.tenantId))
      return c.json({ error: "forbidden" }, 403);
    const wasm = await getKernel();
    try {
      return c.json(computeSampleSizeWasm(wasm, parsed.data.input));
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes("Sample size exceeds safe integer range") ||
          error.message.includes("Invalid sample size parameters"))
      )
        return c.json({ error: "invalid_request" }, 400);
      throw error;
    }
  });
  function read<T>(
    load: (client: DbClient, query: WindowQuery) => Promise<T>,
    present: (query: WindowQuery, data: T) => Promise<object>,
  ): Handler<AdminEnv> {
    return async (c) => {
      const parsed = WindowSchema.safeParse(withDefaultAdminTenant(c.var.admin, c.req.query()));
      if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
      const query = parsed.data;
      if (!canAdminTenant(c.var.admin, query.tenantId)) return c.json({ error: "forbidden" }, 403);
      const data = await withTenantTransaction(
        pool,
        query.tenantId,
        (client) => load(client, query),
        { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: 5_000 },
      );
      return c.json(await present(query, data));
    };
  }
  const summary = read(getSurveysSummary, async (_, data) => data);
  app.get("/surveys/summary", summary);
  app.get("/analytics/surveys", summary);
  app.get(
    "/analytics/overview",
    read(loadAnalyticsOverview, async (query, data) =>
      presentAnalyticsOverview(await getKernel(), query, data),
    ),
  );
  return app;
}
