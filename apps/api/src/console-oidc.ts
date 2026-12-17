/**
 * Archway Console Phase 3 first-party OIDC principal resolver for the Convert API.
 *
 * Dark-launched and disabled by default. It mirrors the Convert Admin verifier (`apps/admin/src/auth.ts`):
 * RS256 only, pinned issuer JWKS, exact issuer and audience, human `owner` or `admin` actors, and a mandatory
 * `(org_id, store_id) -> tenantId` binding with no default-tenant fallback. Every defect fails closed and
 * never falls back to a static admin token.
 */
import { scanForSecretsOrPii } from "@archwayai/convert-config";
import {
  createLocalJWKSet,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import type { AdminDenial, AdminSessionResolver } from "./admin-auth.ts";
import { parseLeadTargetUrl } from "./routes/promo-leads.ts";

const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
/** `console:` + subject must stay within the 128-char actor limit enforced by the audit routes. */
const SUBJECT = /^[A-Za-z0-9._:-]{1,120}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TOKEN_CHARS = 8192;
const CLOCK_TOLERANCE_SECONDS = 30;
const JWKS_TIMEOUT_MS = 5000;
const JWKS_MAX_BYTES = 256 * 1024;
export const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_MAX_AGE_MS = 10 * 60_000;
const OPERATOR_ROLES = new Set(["owner", "admin"]);

type Env = Record<string, string | undefined>;

export interface ConsoleOidcConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  /** `${orgId}\0${storeId}` to lower-cased tenant UUID. */
  readonly bindings: ReadonlyMap<string, string>;
}

export type ConsoleOidcConfigResult =
  | { readonly ok: true; readonly config: ConsoleOidcConfig }
  | { readonly ok: false; readonly error: string };

export interface ConsoleOidcOptions {
  /** Injected key resolver for isolated tests; skips every JWKS network fetch. */
  readonly jwks?: JWTVerifyGetKey;
  /** Injected fetcher for the issuer JWKS document; defaults to the global `fetch`. */
  readonly fetchJwks?: typeof fetch;
}

/** `off` keeps every existing path; `on` enforces OIDC; `invalid` is a malformed flag and fails closed. */
export function consoleOidcMode(env: Env): "off" | "on" | "invalid" {
  const flag = env.CONSOLE_OIDC_ENABLED;
  if (flag === undefined || flag === "" || flag === "false") return "off";
  return flag === "true" ? "on" : "invalid";
}

const deny = (status: AdminDenial["status"], error: string): AdminDenial => ({
  kind: "denied",
  status,
  error,
});

function loopbackAllowed(env: Env) {
  return env.NODE_ENV === "test" || env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP === "true";
}

function endpointUrl(value: string | undefined, env: Env): URL | null {
  if (!value || !URL.canParse(value)) return null;
  if (value.includes("?") || value.includes("#") || value.includes("@")) return null;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === "https:") return parseLeadTargetUrl(value) ? url : null;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return url.protocol === "http:" && loopback && url.port !== "" && loopbackAllowed(env)
    ? url
    : null;
}

function parseBindings(raw: string | undefined): Map<string, string> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const bindings = new Map<string, string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { orgId, storeId, tenantId, ...extra } = entry as Record<string, unknown>;
    if (
      Object.keys(extra).length > 0 ||
      typeof orgId !== "string" ||
      typeof storeId !== "string" ||
      typeof tenantId !== "string" ||
      !IDENTIFIER.test(orgId) ||
      !IDENTIFIER.test(storeId) ||
      !UUID.test(tenantId)
    )
      return null;
    const key = `${orgId}\0${storeId}`;
    if (bindings.has(key)) return null;
    bindings.set(key, tenantId.toLowerCase());
  }
  return bindings;
}

/** Validates the OIDC settings; every defect is reported as the same opaque unconfigured error. */
export function validateConsoleOidcConfig(env: Env): ConsoleOidcConfigResult {
  const bad = { ok: false, error: "console_oidc_unconfigured" } as const;
  const issuerValue = env.CONSOLE_OIDC_ISSUER;
  const issuer = endpointUrl(issuerValue, env);
  if (!issuer || !issuerValue || issuer.origin !== issuerValue) return bad;

  const audienceValue = env.CONSOLE_OIDC_AUDIENCE;
  const audience = endpointUrl(audienceValue, env);
  if (!audience || !audienceValue) return bad;
  const canonicalAudience =
    audience.pathname === "/" ? audience.origin : audience.origin + audience.pathname;
  if (
    audienceValue !== canonicalAudience ||
    audience.pathname.includes("//") ||
    (audience.pathname !== "/" && audience.pathname.endsWith("/"))
  )
    return bad;

  const clientId = env.CONSOLE_OIDC_CLIENT_ID;
  if (!clientId || !clientId.trim()) return bad;
  const bindings = parseBindings(env.CONSOLE_OIDC_STORE_BINDINGS_JSON);
  if (!bindings) return bad;
  return { ok: true, config: { issuer: issuerValue, audience: audienceValue, clientId, bindings } };
}

class JwksUnavailableError extends Error {}

interface JwksEntry {
  readonly set: JWTVerifyGetKey;
  readonly fetchedAt: number;
}

async function readCapped(response: Response, limit: number): Promise<string | null> {
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      size += read.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(read.value);
    }
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Issuer-pinned remote key set: single-flight, cached, refreshed on an unknown `kid` once per cooldown. */
function remoteKeys(issuer: string, doFetch: typeof fetch): JWTVerifyGetKey {
  let cached: JwksEntry | undefined;
  let inflight: Promise<JwksEntry> | undefined;
  /** Start time of the latest fetch attempt, successful or not, for the refresh cooldown. */
  let lastAttempt: number | undefined;

  async function fetchJwks(): Promise<JwksEntry> {
    try {
      const response = await doFetch(`${issuer}/.well-known/jwks.json`, {
        method: "GET",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new JwksUnavailableError();
      }
      const raw = await readCapped(response, JWKS_MAX_BYTES);
      if (raw === null) throw new JwksUnavailableError();
      const document = JSON.parse(raw) as { keys?: unknown } | null;
      if (!document || !Array.isArray(document.keys)) throw new JwksUnavailableError();
      return { set: createLocalJWKSet(document as JSONWebKeySet), fetchedAt: Date.now() };
    } catch {
      throw new JwksUnavailableError();
    }
  }

  function refresh(): Promise<JwksEntry> {
    if (inflight) return inflight;
    lastAttempt = Date.now();
    const pending = fetchJwks()
      .then((entry) => (cached = entry))
      .finally(() => {
        inflight = undefined;
      });
    inflight = pending;
    return pending;
  }

  const refreshAllowed = () =>
    inflight !== undefined ||
    lastAttempt === undefined ||
    Date.now() - lastAttempt >= JWKS_REFRESH_COOLDOWN_MS;

  return async (header, token) => {
    let entry = cached;
    if (!entry || Date.now() - entry.fetchedAt > JWKS_MAX_AGE_MS) {
      // A stale keyset is never served as fresh, and a recent attempt keeps the issuer from being flooded.
      if (!refreshAllowed()) throw new JwksUnavailableError();
      entry = await refresh();
    }
    try {
      return await entry.set(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey && refreshAllowed())
        return (await refresh()).set(header, token);
      throw error;
    }
  };
}

function bind(payload: JWTPayload, config: ConsoleOidcConfig) {
  const { sub } = payload;
  if (typeof sub !== "string" || !SUBJECT.test(sub)) return deny(401, "unauthorized");
  if (payload.actor_kind !== "person") return deny(403, "forbidden");
  const { org_id: orgId, org_role: orgRole, store_id: storeId } = payload;
  if (typeof orgId !== "string" || !IDENTIFIER.test(orgId)) return deny(403, "forbidden");
  if (typeof orgRole !== "string" || !OPERATOR_ROLES.has(orgRole)) return deny(403, "forbidden");
  // An absent store grants nothing: there is no default, sole-binding or tenant-env selection.
  if (typeof storeId !== "string" || !IDENTIFIER.test(storeId)) return deny(403, "forbidden");
  const tenantId = config.bindings.get(`${orgId}\0${storeId}`);
  if (!tenantId) return deny(403, "forbidden");
  const actor = `console:${sub}`;
  if (scanForSecretsOrPii({ actor }).length > 0) return deny(403, "forbidden");
  return { actor, allowedTenantIds: [tenantId] } as const;
}

/**
 * Builds the resolver the admin middleware calls with the presented bearer token. The result is either the
 * single-tenant principal bound to the token's `(org_id, store_id)` or a structured fail-closed denial.
 */
export function createConsoleOidcResolver(
  config: ConsoleOidcConfig,
  options: ConsoleOidcOptions = {},
): AdminSessionResolver {
  const keys = options.jwks ?? remoteKeys(config.issuer, options.fetchJwks ?? fetch);
  return async (token) => {
    if (token.length > MAX_TOKEN_CHARS) return deny(401, "unauthorized");
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ["RS256"],
        issuer: config.issuer,
        audience: config.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ["exp"],
      });
      if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp))
        return deny(401, "unauthorized");
      const { aud } = payload;
      if (
        Array.isArray(aud)
          ? !aud.every((v): v is string => typeof v === "string" && v.length > 0) ||
            !aud.includes(config.audience)
          : aud !== config.audience
      )
        return deny(401, "unauthorized");
      if (
        payload.iat !== undefined &&
        (!Number.isFinite(payload.iat) || payload.iat > Date.now() / 1000 + CLOCK_TOLERANCE_SECONDS)
      )
        return deny(401, "unauthorized");
      return bind(payload, config);
    } catch (error) {
      return error instanceof JwksUnavailableError
        ? deny(503, "console_oidc_unavailable")
        : deny(401, "unauthorized");
    }
  };
}
