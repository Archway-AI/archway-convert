import { createHash, timingSafeEqual } from "node:crypto";
import { isValidUuid } from "@archwayai/convert-db";
import type { Secret } from "@archwayai/convert-host";
import type { MiddlewareHandler } from "hono";
import { MIN_SECRET_BYTES } from "./signature.ts";

/** Who an admin bearer token authenticates, and which tenants it may read or change. */
export interface AdminPrincipal {
  /** Recorded as the config audit actor; never taken from the request body. */
  readonly actor: string;
  readonly allowedTenantIds: "all" | readonly string[];
}

/** A structured refusal that the middleware maps to its exact status, never to another credential path. */
export interface AdminDenial {
  readonly kind: "denied";
  readonly status: 401 | 403 | 503;
  readonly error: string;
}

export type AdminSessionResult = AdminPrincipal | AdminDenial | null;

/** Maps a presented bearer token to its principal, `null` (401), or a structured denial. */
export type AdminSessionResolver = (
  token: string,
) => Promise<AdminSessionResult> | AdminSessionResult;

export interface AdminEnv {
  Variables: { admin: AdminPrincipal };
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

/**
 * A resolver over a fixed token-to-principal map, validated up front: tokens under 16 bytes, empty actors, and
 * non-UUID tenant ids are refused. Every entry is compared in constant time over fixed-length digests.
 */
export function adminTokenMap(
  entries: Iterable<readonly [Secret, AdminPrincipal]>,
): AdminSessionResolver {
  const table = [...entries].map(([token, principal]) => {
    if (Buffer.byteLength(token.reveal(), "utf8") < MIN_SECRET_BYTES) {
      throw new Error(`Admin tokens must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    if (principal.actor.trim().length === 0) {
      throw new Error("Admin principals need a non-empty actor");
    }
    if (principal.allowedTenantIds !== "all" && !principal.allowedTenantIds.every(isValidUuid)) {
      throw new Error("Admin principal tenant ids must be UUIDs");
    }
    const normalized: AdminPrincipal = {
      actor: principal.actor,
      allowedTenantIds:
        principal.allowedTenantIds === "all"
          ? "all"
          : principal.allowedTenantIds.map((id) => id.toLowerCase()),
    };
    return { digest: digest(token.reveal()), principal: normalized };
  });
  if (table.length === 0) {
    throw new Error("adminTokenMap needs at least one token");
  }
  return (token) => {
    const presented = digest(token);
    let found: AdminPrincipal | null = null;
    for (const entry of table) {
      if (timingSafeEqual(entry.digest, presented)) {
        found = entry.principal;
      }
    }
    return found;
  };
}

/** Case-insensitive on both sides, so a custom resolver's upper-case UUIDs still match. */
export function canAdminTenant(principal: AdminPrincipal, tenantId: string): boolean {
  const wanted = tenantId.toLowerCase();
  return (
    principal.allowedTenantIds === "all" ||
    principal.allowedTenantIds.some((id) => id.toLowerCase() === wanted)
  );
}

/** A legacy principal (anything carrying `actor`) is never a denial, even with extra fields such as `kind`. */
function isAdminDenial(value: AdminPrincipal | AdminDenial): value is AdminDenial {
  return (
    !("actor" in value) &&
    "kind" in value &&
    value.kind === "denied" &&
    (value.status === 401 || value.status === 403 || value.status === 503) &&
    typeof value.error === "string"
  );
}

/** Requires `Authorization: Bearer <token>` that the resolver maps to a principal; exposes it as `c.var.admin`. */
export function adminSession(resolve: AdminSessionResolver): MiddlewareHandler<AdminEnv> {
  return async (c, next) => {
    const match = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "");
    const result = match ? await resolve(match[1]!) : null;
    if (result === null) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (isAdminDenial(result)) {
      c.header("cache-control", "private, no-store");
      return c.json({ error: result.error }, result.status);
    }
    c.set("admin", result);
    await next();
  };
}
