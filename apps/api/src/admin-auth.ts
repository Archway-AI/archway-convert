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

/** Maps a presented bearer token to its principal, or `null` to refuse it. */
export type AdminSessionResolver = (
  token: string,
) => Promise<AdminPrincipal | null> | AdminPrincipal | null;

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

/** Requires `Authorization: Bearer <token>` that the resolver maps to a principal; exposes it as `c.var.admin`. */
export function adminSession(resolve: AdminSessionResolver): MiddlewareHandler<AdminEnv> {
  return async (c, next) => {
    const match = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "");
    const principal = match ? await resolve(match[1]!) : null;
    if (principal === null) {
      return c.json({ error: "unauthorized" }, 401);
    }
    c.set("admin", principal);
    await next();
  };
}
