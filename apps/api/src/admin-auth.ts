import { createHash, timingSafeEqual } from "node:crypto";
import { isValidUuid } from "@archwayai/convert-db";
import type { Secret } from "@archwayai/convert-host";
import type { MiddlewareHandler } from "hono";
import { MIN_SECRET_BYTES, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "./signature.ts";
import { STOREFRONT_TOKEN_HEADER } from "./storefront-auth.ts";

export const ADMIN_SCOPES = [
  "config:read",
  "config:write",
  "experiments:promote",
  "breakglass:force",
] as const;
export type AdminScope = (typeof ADMIN_SCOPES)[number];
export type AdminActorKind = "person" | "agent";

/** Who an admin bearer token authenticates, and which tenants it may read or change. */
export interface AdminPrincipal {
  /** Recorded as the config audit actor; never taken from the request body. */
  readonly actor: string;
  readonly allowedTenantIds: "all" | readonly string[];
  /** Omitted means `"person"`. An agent's live writes need a human approval warrant and never break-glass force. */
  readonly actorKind?: AdminActorKind | undefined;
  /** Omitted means every scope (legacy person tokens). When present it is enforced exactly. */
  readonly scopes?: readonly AdminScope[] | undefined;
}

export function hasAdminScope(principal: AdminPrincipal, scope: AdminScope): boolean {
  return principal.scopes === undefined || principal.scopes.includes(scope);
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

export type HeaderMap = Headers | Readonly<Record<string, string | string[] | undefined>>;

export const S2S_HEADER_SIGNATURE = "x-archway-s2s-signature" as const;
export const S2S_HEADER_TIMESTAMP = "x-archway-s2s-timestamp" as const;
export const S2S_HEADER_NONCE = "x-archway-s2s-nonce" as const;

export const CONFLICTING_ADMIN_CREDENTIAL_HEADERS = [
  S2S_HEADER_SIGNATURE,
  S2S_HEADER_TIMESTAMP,
  S2S_HEADER_NONCE,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  STOREFRONT_TOKEN_HEADER,
  "x-admin-token",
  "x-api-key",
  "x-shopify-hmac-sha256",
  "x-console-signature",
  "x-hub-signature",
  "x-hub-signature-256",
] as const;

const STRICT_BEARER_RE = /^Bearer ([^\s,]+)$/;
const SECOND_AUTH_SCHEME_RE = /\s(?:bearer|basic|digest|hmac|token)\s/i;

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function headerIsPresent(headers: HeaderMap, name: string): boolean {
  if (headers instanceof Headers) {
    return headers.has(name);
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || value === undefined) continue;
    if (typeof value === "string") return true;
    if (Array.isArray(value) && value.length > 0) return true;
  }
  return false;
}

function inspectAuthorizationHeader(headers: HeaderMap): {
  readonly present: boolean;
  readonly duplicate: boolean;
} {
  if (headers instanceof Headers) {
    const val = headers.get("authorization");
    if (val === null) return { present: false, duplicate: false };
    const trimmed = val.trim();
    const duplicate = trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed);
    return { present: trimmed.length > 0, duplicate };
  }
  let count = 0;
  let hasNonEmpty = false;
  let duplicate = false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization" || value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      count += value.length;
      if (value.length > 1) duplicate = true;
      for (const item of value) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (trimmed.length > 0) hasNonEmpty = true;
        if (trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed)) duplicate = true;
      }
    } else if (typeof value === "string") {
      count += 1;
      const trimmed = value.trim();
      if (trimmed.length > 0) hasNonEmpty = true;
      if (trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed)) duplicate = true;
    }
  }
  if (count > 1) duplicate = true;
  return { present: hasNonEmpty, duplicate };
}

/**
 * Rejects requests presenting duplicate `Authorization` headers or both an `Authorization` header and
 * S2S HMAC / alternate credential headers with `401 dual_credentials_rejected` per the Archway Console
 * App Plug-In Standard.
 */
export function rejectDualCredentials(
  headers: HeaderMap,
  conflictingHeaders: readonly string[] = CONFLICTING_ADMIN_CREDENTIAL_HEADERS,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401; readonly error: "dual_credentials_rejected" } {
  const auth = inspectAuthorizationHeader(headers);
  if (auth.duplicate) {
    return { ok: false, status: 401, error: "dual_credentials_rejected" };
  }
  if (!auth.present) return { ok: true };
  if (conflictingHeaders.some((name) => headerIsPresent(headers, name))) {
    return { ok: false, status: 401, error: "dual_credentials_rejected" };
  }
  return { ok: true };
}

function mergeVaryAuthorization(existingValues: readonly string[]): string {
  const tokens: string[] = [];
  const seenLower = new Set<string>();
  for (const raw of existingValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed === "*") return "*";
      const lower = trimmed.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        tokens.push(trimmed);
      }
    }
  }
  if (!seenLower.has("authorization")) {
    tokens.push("Authorization");
  }
  return tokens.join(", ");
}

/**
 * Applies Archway Console admin security headers (`Cache-Control: private, no-store`,
 * `Vary: Authorization`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`).
 */
export function applyAdminResponseHeaders(headers: Headers): Headers;
export function applyAdminResponseHeaders(headers: Record<string, string>): Record<string, string>;
export function applyAdminResponseHeaders(
  headers: Headers | Record<string, string>,
): Headers | Record<string, string> {
  if (headers instanceof Headers) {
    headers.set("cache-control", "private, no-store");
    const existingVary = headers.get("vary");
    headers.set("vary", mergeVaryAuthorization(existingVary ? [existingVary] : []));
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "no-referrer");
    return headers;
  }
  const dict = headers as Record<string, string>;
  const existingVaryValues: string[] = [];
  for (const key of Object.keys(dict)) {
    const lower = key.toLowerCase();
    if (lower === "cache-control" && key !== "Cache-Control") delete dict[key];
    if (lower === "x-content-type-options" && key !== "X-Content-Type-Options") delete dict[key];
    if (lower === "referrer-policy" && key !== "Referrer-Policy") delete dict[key];
    if (lower === "vary") {
      const val = dict[key];
      if (typeof val === "string") existingVaryValues.push(val);
      if (key !== "Vary") delete dict[key];
    }
  }
  dict["Cache-Control"] = "private, no-store";
  dict["Vary"] = mergeVaryAuthorization(existingVaryValues);
  dict["X-Content-Type-Options"] = "nosniff";
  dict["Referrer-Policy"] = "no-referrer";
  return headers;
}

const ADMIN_ERROR_HEADERS = Object.freeze(applyAdminResponseHeaders({}));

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
    if (
      principal.actorKind !== undefined &&
      principal.actorKind !== "person" &&
      principal.actorKind !== "agent"
    ) {
      throw new Error("Admin principal actorKind must be person or agent");
    }
    if (
      principal.scopes !== undefined &&
      !principal.scopes.every((scope) => (ADMIN_SCOPES as readonly string[]).includes(scope))
    ) {
      throw new Error("Admin principal scopes must be known admin scopes");
    }
    const normalized: AdminPrincipal = {
      actor: principal.actor,
      allowedTenantIds:
        principal.allowedTenantIds === "all"
          ? "all"
          : principal.allowedTenantIds.map((id) => id.toLowerCase()),
      ...(principal.actorKind === undefined ? {} : { actorKind: principal.actorKind }),
      ...(principal.scopes === undefined ? {} : { scopes: [...new Set(principal.scopes)] }),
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

export type AdminTenantResolution =
  | { readonly ok: true; readonly tenantId: string }
  | { readonly ok: false; readonly status: 400 | 403; readonly error: string };

/**
 * An explicit tenant must be one the principal administers. An omitted tenant defaults only for a principal bound to
 * exactly one tenant (a Console OIDC store session or a Shopify Admin shop session); it never widens scope.
 */
export function resolveAdminTenant(
  admin: AdminPrincipal,
  requested?: string,
): AdminTenantResolution {
  if (requested !== undefined) {
    return canAdminTenant(admin, requested)
      ? { ok: true, tenantId: requested.toLowerCase() }
      : { ok: false, status: 403, error: "forbidden_tenant" };
  }
  if (Array.isArray(admin.allowedTenantIds) && admin.allowedTenantIds.length === 1) {
    return { ok: true, tenantId: admin.allowedTenantIds[0]!.toLowerCase() };
  }
  return { ok: false, status: 400, error: "tenant_required" };
}

/**
 * Fills an omitted `tenantId` on a request object for a single-tenant principal, so the route's own schema and tenant
 * check run unchanged. Anything else (a supplied `tenantId`, a non-object, a multi-tenant principal) is returned as is.
 */
export function withDefaultAdminTenant(admin: AdminPrincipal, raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  if ((raw as Record<string, unknown>)["tenantId"] !== undefined) return raw;
  const tenant = resolveAdminTenant(admin, undefined);
  return tenant.ok ? { ...raw, tenantId: tenant.tenantId } : raw;
}

const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const MAX_ADMIN_BEARER_LENGTH = 8192;

function jwtAlgorithm(token: string): unknown {
  if (token.length > MAX_ADMIN_BEARER_LENGTH) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((part) => JWT_SEGMENT_RE.test(part))) return undefined;
  try {
    const header: unknown = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    return typeof header === "object" && header !== null && !Array.isArray(header)
      ? (header as Record<string, unknown>)["alg"]
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Routes a bearer token to exactly one resolver by its JWT header `alg`: `RS256` to Console OIDC and `HS256` to the
 * Shopify Admin session verifier. A token never falls back to the other resolver, and any other shape is `null`.
 */
export function composeAlgPartitionedAdminResolvers(resolvers: {
  readonly oidc?: AdminSessionResolver | undefined;
  readonly shopify?: AdminSessionResolver | undefined;
}): AdminSessionResolver {
  return (token) => {
    const alg = jwtAlgorithm(token);
    if (alg === "RS256") return resolvers.oidc ? resolvers.oidc(token) : null;
    if (alg === "HS256") return resolvers.shopify ? resolvers.shopify(token) : null;
    return null;
  };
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

/**
 * Requires a single `Authorization: Bearer <token>` that the resolver maps to a principal;
 * rejects dual credentials fail-closed with 401, exposes the principal as `c.var.admin`, and emits
 * `Cache-Control: private, no-store` plus admin security headers on every response (success and error).
 */
export function adminSession(resolve: AdminSessionResolver): MiddlewareHandler<AdminEnv> {
  return async (c, next) => {
    const dual = rejectDualCredentials(c.req.raw.headers);
    if (!dual.ok) {
      return c.json({ error: dual.error }, dual.status, ADMIN_ERROR_HEADERS);
    }
    const match = STRICT_BEARER_RE.exec(c.req.header("authorization") ?? "");
    const result = match ? await resolve(match[1]!) : null;
    if (result === null) {
      return c.json({ error: "unauthorized" }, 401, ADMIN_ERROR_HEADERS);
    }
    if (isAdminDenial(result)) {
      return c.json({ error: result.error }, result.status, ADMIN_ERROR_HEADERS);
    }
    c.set("admin", result);
    await next();
    try {
      applyAdminResponseHeaders(c.res.headers);
    } catch {
      const headers = applyAdminResponseHeaders(new Headers(c.res.headers));
      c.res = new Response(c.res.body, {
        status: c.res.status,
        statusText: c.res.statusText,
        headers,
      });
    }
  };
}

export function requireAdminScope(scope: AdminScope): MiddlewareHandler<AdminEnv> {
  return async (c, next) => {
    if (!hasAdminScope(c.var.admin, scope)) {
      return c.json({ error: "insufficient_scope", required: scope }, 403, ADMIN_ERROR_HEADERS);
    }
    await next();
  };
}
