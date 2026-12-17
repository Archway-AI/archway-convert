import { createHmac, timingSafeEqual } from "node:crypto";
import { gatewayAuthorization, UUID } from "./http";

// Server-only: reads gateway secrets from the environment. Never import from a "use client" module.

export interface AdminGatewayContext {
  /** Exactly one `Bearer <token>` credential, forwarded verbatim to apps/api. */
  authorization: string;
  /** Lowercased UUID, always a member of `allowedTenantIds()`. */
  tenantId: string;
  orgId?: string;
  actorId?: string;
  role?: string;
  verifiedGatewaySignature: boolean;
}

export type AdminSessionResult =
  | { ok: true; context: AdminGatewayContext }
  | { ok: false; status: 401 | 403 | 503; error: string };

export interface AdminSessionOptions {
  /** The `tenantId` query parameter, when the route accepts one. */
  requestedTenantId?: string | null;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
}

export const GATEWAY_SIGNATURE_DOMAIN = "archway_convert_admin_gateway\0";
export const GATEWAY_MAX_SKEW_SECONDS = 300;
export const GATEWAY_MIN_SECRET_BYTES = 32;
const MAX_METADATA_LENGTH = 128;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@|+-]*$/;
const ROLE = /^[a-z][a-z0-9_-]*$/;
const TIMESTAMP = /^\d{1,12}$/;
const SIGNATURE = /^(?:sha256=)?([0-9a-f]{64})$/i;

const unconfigured = { ok: false, status: 503, error: "api_unconfigured" } as const;
const unauthorized = { ok: false, status: 401, error: "unauthorized" } as const;
const mismatch = { ok: false, status: 403, error: "tenant_mismatch" } as const;

/** Lowercased, deduplicated tenant allowlist, or empty (fail closed) if any configured entry is malformed. */
export function allowedTenantIds(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const tenants = new Set<string>();
  const list = env.CONVERT_TENANT_IDS;
  if (list) {
    for (const raw of list.split(",")) {
      const entry = raw.trim();
      if (!entry) continue;
      if (!UUID.test(entry)) return [];
      tenants.add(entry.toLowerCase());
    }
  }
  const single = env.CONVERT_TENANT_ID;
  if (single) {
    if (!UUID.test(single)) return [];
    tenants.add(single.toLowerCase());
  }
  return [...tenants];
}

/** The tenant used when the request names none: CONVERT_TENANT_ID, else the sole allowlisted tenant. */
export function defaultTenantId(env: NodeJS.ProcessEnv = process.env): string | null {
  const allowed = allowedTenantIds(env);
  if (!allowed.length) return null;
  if (env.CONVERT_TENANT_ID) return env.CONVERT_TENANT_ID.toLowerCase();
  return allowed.length === 1 ? allowed[0]! : null;
}

type Metadata = { orgId?: string; actorId?: string; role?: string };

type HeaderReader = Pick<Headers, "get">;

/** Absent or empty headers are omitted; anything else must be a short, printable, safe identifier. */
function metadata(headers: HeaderReader): Metadata | null {
  const out: Metadata = {};
  const fields = [
    ["orgId", "x-archway-org-id", IDENTIFIER],
    ["actorId", "x-archway-actor-id", IDENTIFIER],
    ["role", "x-archway-role", ROLE],
  ] as const;
  for (const [key, header, pattern] of fields) {
    const value = headers.get(header);
    if (value === null || value === "") continue;
    if (value.length > MAX_METADATA_LENGTH || !pattern.test(value)) return null;
    out[key] = value;
  }
  return out;
}

function canonicalPayload(timestamp: string, tenantId: string, meta: Metadata) {
  // Newline cannot appear in TIMESTAMP, UUID, IDENTIFIER, or ROLE, preventing cross-field delimiter ambiguity.
  return (
    GATEWAY_SIGNATURE_DOMAIN +
    [timestamp, tenantId, meta.orgId ?? "", meta.actorId ?? "", meta.role ?? ""].join("\n")
  );
}

function hmac(secret: string, payload: string) {
  return createHmac("sha256", secret).update(payload, "utf8").digest();
}

function verifySignature(
  headers: HeaderReader,
  secret: string,
  tenantId: string,
  meta: Metadata,
  nowMs: number,
) {
  const timestamp = headers.get("x-archway-gateway-timestamp");
  const signature = headers.get("x-archway-gateway-signature")?.match(SIGNATURE)?.[1];
  if (!timestamp || !TIMESTAMP.test(timestamp) || !signature) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > GATEWAY_MAX_SKEW_SECONDS)
    return false;
  const expected = hmac(secret, canonicalPayload(timestamp, tenantId, meta));
  const actual = Buffer.from(signature, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Verifies the Archway Console gateway session: a single bearer credential, an allowlisted tenant
 * and, when CONVERT_ADMIN_GATEWAY_SECRET is set, a fresh HMAC attestation over tenant and identity.
 */
export function resolveAdminSession(
  headers: HeaderReader,
  options: AdminSessionOptions = {},
): AdminSessionResult {
  const env = options.env ?? process.env;
  const allowed = allowedTenantIds(env);
  if (!allowed.length) return unconfigured;
  const secret = env.CONVERT_ADMIN_GATEWAY_SECRET;
  if (secret !== undefined && Buffer.byteLength(secret, "utf8") < GATEWAY_MIN_SECRET_BYTES)
    return unconfigured;

  const authorization = gatewayAuthorization(headers);
  if (!authorization) return unauthorized;

  const fromQuery = options.requestedTenantId ?? null;
  const fromHeader = headers.get("x-archway-tenant-id");
  if (
    fromQuery !== null &&
    fromHeader !== null &&
    fromQuery.toLowerCase() !== fromHeader.toLowerCase()
  )
    return mismatch;
  const requested = fromQuery ?? fromHeader;
  let tenantId: string;
  if (requested !== null) {
    if (!UUID.test(requested) || !allowed.includes(requested.toLowerCase())) return mismatch;
    tenantId = requested.toLowerCase();
  } else {
    const fallback = defaultTenantId(env);
    if (!fallback) return { ok: false, status: 403, error: "tenant_required" };
    tenantId = fallback;
  }

  const meta = metadata(headers);
  if (!meta) return unauthorized;
  const verifiedGatewaySignature =
    secret !== undefined &&
    verifySignature(headers, secret, tenantId, meta, options.nowMs ?? Date.now());
  if (secret !== undefined && !verifiedGatewaySignature) return unauthorized;

  return {
    ok: true,
    context: { authorization, tenantId, ...meta, verifiedGatewaySignature },
  };
}

export interface GatewaySigningInput {
  secret: string;
  tenantId: string;
  orgId?: string;
  actorId?: string;
  role?: string;
  /** Defaults to the current time. */
  nowMs?: number;
}

/** The headers an Archway Console gateway attaches so this app can verify tenant and identity. */
export function signAdminGatewayHeaders(input: GatewaySigningInput): Record<string, string> {
  const timestamp = String(Math.floor((input.nowMs ?? Date.now()) / 1000));
  const tenantId = input.tenantId.toLowerCase();
  const meta: Metadata = {
    ...(input.orgId ? { orgId: input.orgId } : {}),
    ...(input.actorId ? { actorId: input.actorId } : {}),
    ...(input.role ? { role: input.role } : {}),
  };
  const signature = hmac(input.secret, canonicalPayload(timestamp, tenantId, meta)).toString("hex");
  return {
    "x-archway-tenant-id": tenantId,
    ...(meta.orgId ? { "x-archway-org-id": meta.orgId } : {}),
    ...(meta.actorId ? { "x-archway-actor-id": meta.actorId } : {}),
    ...(meta.role ? { "x-archway-role": meta.role } : {}),
    "x-archway-gateway-timestamp": timestamp,
    "x-archway-gateway-signature": `sha256=${signature}`,
  };
}

/** Accepts a server page's incoming headers (including Next ReadonlyHeaders) or a bare credential. */
export type AdminCredentials = string | null | HeaderReader;

export function sessionFrom(credentials: AdminCredentials, options: AdminSessionOptions = {}) {
  if (typeof credentials === "object" && credentials !== null) {
    return resolveAdminSession(credentials, options);
  }
  let headers: Headers;
  try {
    headers = new Headers(credentials ? { authorization: credentials } : {});
  } catch {
    headers = new Headers();
  }
  return resolveAdminSession(headers, options);
}
