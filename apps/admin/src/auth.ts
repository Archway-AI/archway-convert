/**
 * Server-only Archway Console Phase 3 first-party OIDC gateway adapter.
 *
 * Disabled by default. When `CONSOLE_OIDC_ENABLED=true` every admin entry point must call
 * `authorizeAdminRequest` / `authorizeAdminAuthorization`; any configuration, token, JWKS or
 * binding problem fails closed and never falls back to preview or legacy credentials.
 */
import {
  createLocalJWKSet,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import {
  crossOrigin,
  gatewayAuthorization,
  privateHost,
  readJsonBodyWithLimit,
  UUID,
} from "./http";

const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const BEARER = /^Bearer (\S+)$/;
const MAX_TOKEN_CHARS = 8192;
const CLOCK_TOLERANCE_SECONDS = 30;
const JWKS_TIMEOUT_MS = 5000;
const JWKS_MAX_BYTES = 256 * 1024;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_MAX_AGE_MS = 10 * 60_000;
const OPERATOR_ROLES = new Set(["owner", "admin"]);

type Env = Record<string, string | undefined>;

export type ConsoleOidcConfig = {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  /** `${orgId}\0${storeId}` to lower-cased tenant UUID. */
  readonly bindings: ReadonlyMap<string, string>;
};

export type ConsoleOidcConfigResult =
  | { readonly ok: true; readonly config: ConsoleOidcConfig }
  | { readonly ok: false; readonly error: string };

export type AdminPrincipal = {
  readonly subject: string;
  readonly orgId: string;
  readonly storeId: string;
  readonly orgRole: "owner" | "admin";
  readonly tenantId: string;
  /** The verified `Bearer <jwt>` header, the only credential forwarded downstream. */
  readonly authorization: string;
};

export type AdminAuthorization =
  | { readonly kind: "disabled" }
  | { readonly kind: "granted"; readonly principal: AdminPrincipal }
  | { readonly kind: "denied"; readonly status: 401 | 403 | 503; readonly error: string };

export type AdminAuthOptions = {
  readonly env?: Env;
  /** Injected key resolver for isolated tests; skips every JWKS network fetch. */
  readonly jwks?: JWTVerifyGetKey;
};

/** `off` keeps every existing path; `on` enforces OIDC; `invalid` is a malformed flag and fails closed. */
export function consoleOidcMode(env: Env = process.env): "off" | "on" | "invalid" {
  const flag = env.CONSOLE_OIDC_ENABLED;
  if (flag === undefined || flag === "" || flag === "false") return "off";
  return flag === "true" ? "on" : "invalid";
}

const deny = (status: 401 | 403 | 503, error: string): AdminAuthorization => ({
  kind: "denied",
  status,
  error,
});
const unconfigured = () => deny(503, "console_oidc_unconfigured");

function loopbackAllowed(env: Env) {
  return env.NODE_ENV === "test" || env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP === "true";
}

function endpointUrl(value: string | undefined, env: Env) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) return null;
  if (value.includes("?") || value.includes("#") || value.includes("@")) return null;
  if (url.protocol === "https:") return privateHost(url.hostname) ? null : url;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return url.protocol === "http:" && loopback && url.port !== "" && loopbackAllowed(env)
    ? url
    : null;
}

function parseBindings(raw: string | undefined) {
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
export function validateConsoleOidcConfig(env: Env = process.env): ConsoleOidcConfigResult {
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

type JwksEntry = { set: JWTVerifyGetKey; fetchedAt: number };
const jwksCache = new Map<string, JwksEntry>();
const jwksInflight = new Map<string, Promise<JwksEntry>>();
/** Start time of the latest fetch attempt per issuer, successful or not, for the refresh cooldown. */
const jwksAttempts = new Map<string, number>();

/** Clears cached issuer keys (tests and key-compromise recovery). */
export function resetConsoleOidcKeyCache() {
  jwksCache.clear();
  jwksInflight.clear();
  jwksAttempts.clear();
}

async function fetchJwks(issuer: string): Promise<JwksEntry> {
  try {
    const response = await fetch(`${issuer}/.well-known/jwks.json`, {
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
    const parsed = await readJsonBodyWithLimit(response, JWKS_MAX_BYTES);
    if (!parsed.ok) throw new JwksUnavailableError();
    const document = parsed.value as { keys?: unknown } | null;
    if (!document || !Array.isArray(document.keys)) throw new JwksUnavailableError();
    return { set: createLocalJWKSet(document as JSONWebKeySet), fetchedAt: Date.now() };
  } catch {
    throw new JwksUnavailableError();
  }
}

/** Single-flight refresh; a failed refresh keeps the previous keys cached but never serves them as fresh. */
function refresh(issuer: string): Promise<JwksEntry> {
  const pending = jwksInflight.get(issuer);
  if (pending) return pending;
  jwksAttempts.set(issuer, Date.now());
  const inflight = fetchJwks(issuer)
    .then((entry) => {
      jwksCache.set(issuer, entry);
      return entry;
    })
    .finally(() => jwksInflight.delete(issuer));
  jwksInflight.set(issuer, inflight);
  return inflight;
}

/** True when no fetch is in flight and the last attempt, of any outcome, is older than the cooldown. */
function refreshAllowed(issuer: string) {
  if (jwksInflight.has(issuer)) return true;
  const last = jwksAttempts.get(issuer);
  return last === undefined || Date.now() - last >= JWKS_REFRESH_COOLDOWN_MS;
}

/** Issuer-pinned remote key set: cached, refreshed on an unknown `kid` at most once per cooldown. */
function remoteKeys(issuer: string): JWTVerifyGetKey {
  return async (header, token) => {
    let entry = jwksCache.get(issuer);
    if (!entry || Date.now() - entry.fetchedAt > JWKS_MAX_AGE_MS) {
      // No fresh keyset: refresh, but a recent failed attempt keeps the issuer from being flooded.
      if (!refreshAllowed(issuer)) throw new JwksUnavailableError();
      entry = await refresh(issuer);
    }
    try {
      return await entry.set(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey && refreshAllowed(issuer))
        return (await refresh(issuer)).set(header, token);
      throw error;
    }
  };
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function bind(
  payload: JWTPayload,
  config: ConsoleOidcConfig,
  authorization: string,
): AdminAuthorization {
  if (!text(payload.sub)) return deny(401, "unauthorized");
  if (payload.actor_kind !== "person") return deny(403, "forbidden");
  const { org_id: orgId, org_role: orgRole, store_id: storeId } = payload;
  if (typeof orgId !== "string" || !IDENTIFIER.test(orgId)) return deny(403, "forbidden");
  if (typeof orgRole !== "string" || !OPERATOR_ROLES.has(orgRole)) return deny(403, "forbidden");
  // An absent store grants nothing: there is no default, sole-binding or tenant-env selection.
  if (typeof storeId !== "string" || !IDENTIFIER.test(storeId)) return deny(403, "forbidden");
  const tenantId = config.bindings.get(`${orgId}\0${storeId}`);
  if (!tenantId) return deny(403, "forbidden");
  return {
    kind: "granted",
    principal: {
      subject: payload.sub,
      orgId,
      storeId,
      orgRole: orgRole as "owner" | "admin",
      tenantId,
      authorization,
    },
  };
}

async function verify(
  authorization: string | null,
  config: ConsoleOidcConfig,
  options: AdminAuthOptions,
): Promise<AdminAuthorization> {
  const token = authorization?.match(BEARER)?.[1];
  if (!authorization || !token || token.length > MAX_TOKEN_CHARS) return deny(401, "unauthorized");
  try {
    const { payload } = await jwtVerify(token, options.jwks ?? remoteKeys(config.issuer), {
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
    const now = Date.now() / 1000;
    if (
      payload.iat !== undefined &&
      (!Number.isFinite(payload.iat) || payload.iat > now + CLOCK_TOLERANCE_SECONDS)
    )
      return deny(401, "unauthorized");
    return bind(payload, config, authorization);
  } catch (error) {
    return error instanceof JwksUnavailableError
      ? deny(503, "console_oidc_unavailable")
      : deny(401, "unauthorized");
  }
}

/**
 * Authorizes a bearer credential supplied as a string (server loaders and route handlers alike).
 * `requestedTenantId` may only narrow the verified binding, never widen it.
 */
export async function authorizeAdminAuthorization(
  authorization: string | null,
  options: AdminAuthOptions & { readonly requestedTenantId?: string | null } = {},
): Promise<AdminAuthorization> {
  const env = options.env ?? process.env;
  const mode = consoleOidcMode(env);
  if (mode === "off") return { kind: "disabled" };
  if (mode === "invalid") return unconfigured();
  const config = validateConsoleOidcConfig(env);
  if (!config.ok) return unconfigured();
  const result = await verify(authorization, config.config, options);
  if (
    result.kind === "granted" &&
    options.requestedTenantId !== undefined &&
    options.requestedTenantId !== null &&
    options.requestedTenantId.toLowerCase() !== result.principal.tenantId
  )
    return deny(403, "tenant_mismatch");
  return result;
}

/** Authorizes a request: reads only `Authorization`, rejects cross-origin and applies `?tenantId=` narrowing. */
export async function authorizeAdminRequest(
  request: Request,
  options: AdminAuthOptions = {},
): Promise<AdminAuthorization> {
  const env = options.env ?? process.env;
  const mode = consoleOidcMode(env);
  if (mode === "off") return { kind: "disabled" };
  if (mode === "invalid" || !validateConsoleOidcConfig(env).ok) return unconfigured();
  if (crossOrigin(request)) return deny(403, "cross_origin");
  const query = new URL(request.url).searchParams;
  return authorizeAdminAuthorization(gatewayAuthorization(request.headers), {
    ...options,
    requestedTenantId: query.has("tenantId") ? query.get("tenantId") || "" : null,
  });
}

/** Alias for callers that already hold a bare bearer token. */
export const authorizeAdminToken = (token: string, options: AdminAuthOptions = {}) =>
  authorizeAdminAuthorization(`Bearer ${token}`, options);
