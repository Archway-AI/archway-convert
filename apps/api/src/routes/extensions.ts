import {
  ApplyExtensionRequestSchema,
  applyAppExtension,
  ExtensionError,
  InspectExtensionRequestSchema,
  inspectAppExtension,
  listInstalledExtensions,
  UninstallExtensionRequestSchema,
  uninstallAppExtension,
} from "@archwayai/convert-config";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type pg from "pg";
import type { z } from "zod";
import { requireAdminScope, resolveAdminTenant, type AdminEnv } from "../admin-auth.ts";
import { TenantIdSchema, zodIssues } from "../contract.ts";
import { parseJsonBody } from "../json.ts";
import {
  FunctionSyncError,
  invalidateTenant,
  reconcileHook,
  type ConfigRouteOptions,
} from "./config.ts";

type AdminContext = Context<AdminEnv>;

const forbiddenTenant = (c: AdminContext): Response => c.json({ error: "forbidden_tenant" }, 403);

const requirePersonActor: MiddlewareHandler<AdminEnv> = async (c, next) => {
  if (c.var.admin.actorKind === "agent") {
    return c.json(
      {
        ok: false,
        error: "forbidden_agent_mutation",
        message: "Extension mutations require a person actor",
      },
      403,
    );
  }
  await next();
};

function resolveTenant(
  c: AdminContext,
  requested: string | undefined,
): { ok: true; tenantId: string } | { ok: false; response: Response } {
  const tenant = resolveAdminTenant(c.var.admin, requested);
  if (tenant.ok) return tenant;
  return {
    ok: false,
    response:
      tenant.status === 403
        ? forbiddenTenant(c)
        : c.json({ error: "tenant_required", message: "tenantId is required" }, 400),
  };
}

function optionalTenantId(
  c: AdminContext,
  raw: string | undefined,
): { ok: true; value: string | undefined } | { ok: false; response: Response } {
  if (raw === undefined) return { ok: true, value: undefined };
  const parsed = TenantIdSchema.safeParse(raw);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : {
        ok: false,
        response: c.json({ error: "invalid_request", issues: zodIssues(parsed.error) }, 400),
      };
}

async function readExtensionBody<T extends { readonly tenantId?: string | undefined }>(
  c: AdminContext,
  schema: z.ZodType<T, unknown>,
): Promise<{ ok: true; tenantId: string; value: T } | { ok: false; response: Response }> {
  const body = parseJsonBody(await c.req.text());
  const parsed = schema.safeParse(body.ok ? body.value : undefined);
  if (!body.ok || !parsed.success) {
    return {
      ok: false,
      response: c.json(
        {
          error: "invalid_request",
          issues: body.ok && !parsed.success ? zodIssues(parsed.error) : [],
        },
        400,
      ),
    };
  }
  const tenant = resolveTenant(c, parsed.data.tenantId);
  if (!tenant.ok) return tenant;
  return { ok: true, tenantId: tenant.tenantId, value: parsed.data };
}

function extensionErrorResponse(c: AdminContext, error: unknown): Response {
  if (error instanceof FunctionSyncError) {
    return c.json({ ok: false, error: "function_sync_failed", applied: false }, 502);
  }
  if (error instanceof ExtensionError) {
    if (error.code === "TENANT_NOT_FOUND") {
      return c.json({ ok: false, error: "tenant_not_found", message: error.message }, 404);
    }
    return c.json(
      { ok: false, error: error.code, message: error.message, ...error.details },
      error.status,
    );
  }
  throw error;
}

/**
 * Thin HTTP adapter for `archway.extension.v1` app extension lifecycle endpoints under `/v1/extensions`.
 * Read endpoints require `config:read`; mutation endpoints require `config:write` and a person actor.
 */
export function extensionRoutes(pool: pg.Pool, options?: ConfigRouteOptions): Hono<AdminEnv> {
  const app = new Hono<AdminEnv>();

  app.get("/", requireAdminScope("config:read"), async (c) => {
    const requested = optionalTenantId(c, c.req.query("tenantId"));
    if (!requested.ok) return requested.response;
    const tenant = resolveTenant(c, requested.value);
    if (!tenant.ok) return tenant.response;
    try {
      return c.json(await listInstalledExtensions(pool, tenant.tenantId), 200);
    } catch (error) {
      return extensionErrorResponse(c, error);
    }
  });

  app.post("/inspect", requireAdminScope("config:read"), async (c) => {
    const body = await readExtensionBody(c, InspectExtensionRequestSchema);
    if (!body.ok) return body.response;
    try {
      return c.json(await inspectAppExtension(pool, body.tenantId, body.value), 200);
    } catch (error) {
      return extensionErrorResponse(c, error);
    }
  });

  app.post("/apply", requireAdminScope("config:write"), requirePersonActor, async (c) => {
    const body = await readExtensionBody(c, ApplyExtensionRequestSchema);
    if (!body.ok) return body.response;
    try {
      const reconcile = options?.reconcileFunctions;
      const hook = reconcileHook(reconcile, { shadowMode: options?.shadowMode });
      const result = await applyAppExtension(pool, body.tenantId, body.value, {
        actor: c.var.admin.actor,
        beforeCommit: hook.beforeCommit,
      });
      if (result.applied) {
        invalidateTenant(options?.snapshotCache, body.tenantId);
      }
      return c.json(reconcile ? { ...result, functionSync: hook.functionSync() } : result, 200);
    } catch (error) {
      return extensionErrorResponse(c, error);
    }
  });

  app.post("/uninstall", requireAdminScope("config:write"), requirePersonActor, async (c) => {
    const body = await readExtensionBody(c, UninstallExtensionRequestSchema);
    if (!body.ok) return body.response;
    try {
      const reconcile = options?.reconcileFunctions;
      const hook = reconcileHook(reconcile, { shadowMode: options?.shadowMode });
      const result = await uninstallAppExtension(pool, body.tenantId, body.value, {
        actor: c.var.admin.actor,
        beforeCommit: hook.beforeCommit,
      });
      if (result.uninstalled) {
        invalidateTenant(options?.snapshotCache, body.tenantId);
      }
      return c.json(
        reconcile && result.uninstalled ? { ...result, functionSync: hook.functionSync() } : result,
        200,
      );
    } catch (error) {
      return extensionErrorResponse(c, error);
    }
  });

  return app;
}
