import { lookup as dnsLookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { scanForSecretsOrPii } from "@archwayai/convert-config";
import { createPinnedLookup, isBlockedAddress } from "@archwayai/convert-host/sinks";
import {
  createLocalJWKSet,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
  type JWSHeaderParameters,
} from "jose";
import type { AdminDenial, AdminSessionResolver } from "./admin-auth.ts";
import type { HostResolver, ResolvedAddress } from "./routes/promo-leads.ts";

const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const SUBJECT = /^[A-Za-z0-9._:-]{1,120}$/;
const LOCAL_ROLE = /^[a-z][a-z0-9_:-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_ASCII_URL_RE = /^[\x21-\x7e]+$/;
const STRICT_HTTPS_AUTHORITY_RE = /^https:\/\/[^/:@]+(?:\/|$)/;
const STRICT_LOOPBACK_HTTP_RE =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/|$)/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
] as const;

const MAX_TOKEN_CHARS = 8192;
const MAX_STORE_BINDINGS = 10_000;
export const CLOCK_TOLERANCE_SECONDS = 30;
export const MIN_TOKEN_TTL_SECONDS = 60;
export const DEFAULT_MAX_TOKEN_TTL_SECONDS = 3_600;
const JWKS_TIMEOUT_MS = 5000;
const JWKS_MAX_BYTES = 256 * 1024;
export const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_MAX_AGE_MS = 10 * 60_000;
const ALLOWED_JWT_HEADER_KEYS = new Set(["alg", "kid", "typ"]);
const ALLOWED_JWT_TYPES = new Set(["jwt", "at+jwt", "application/jwt", "application/at+jwt"]);

function isOperatorRole(value: unknown): value is "owner" | "admin" {
  return value === "owner" || value === "admin";
}

function canonicalStoreKeyPart(storeId: string): string {
  return UUID.test(storeId) ? storeId.toLowerCase() : storeId;
}

function hasWhatwgDotSegment(rawUrl: string): boolean {
  const schemeIdx = rawUrl.indexOf("://");
  if (schemeIdx === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) return false;
  return rawUrl
    .slice(pathStart)
    .split("/")
    .some((seg) => {
      const lower = seg.toLowerCase();
      return (
        lower === "." ||
        lower === ".." ||
        lower === "%2e" ||
        lower === ".%2e" ||
        lower === "%2e." ||
        lower === "%2e%2e"
      );
    });
}

/**
 * Strictly parses a canonical lowercase ASCII HTTPS URL (or explicitly opted-in loopback HTTP URL
 * with a non-zero-padded port for local dev/tests). Rejects dot-segments, `//`, explicit `:443`,
 * query/fragment/userinfo, single-label internal hosts, `.internal`/`.local`/`.localdomain`/`.home.arpa`,
 * punycode `xn--`, and non-global IP literals.
 */
function parseStrictCanonicalEndpointUrl(
  rawUrl: string | undefined,
  options: { readonly allowLoopbackHttp?: boolean; readonly maxLength?: number } = {},
): URL | null {
  const maxLength = options.maxLength ?? 512;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  if (
    typeof rawUrl !== "string" ||
    !rawUrl ||
    rawUrl.length > maxLength ||
    !STRICT_ASCII_URL_RE.test(rawUrl) ||
    rawUrl.includes("\\") ||
    rawUrl.includes("?") ||
    rawUrl.includes("#") ||
    hasWhatwgDotSegment(rawUrl)
  ) {
    return null;
  }
  const isHttps = STRICT_HTTPS_AUTHORITY_RE.test(rawUrl);
  const loopbackMatch = allowLoopbackHttp ? STRICT_LOOPBACK_HTTP_RE.exec(rawUrl) : null;
  if (!isHttps && !loopbackMatch) return null;
  if (loopbackMatch) {
    const portNum = Number(loopbackMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname.includes("//")) return null;
  const canonical = rawUrl.endsWith("/") || parsed.pathname !== "/" ? parsed.href : parsed.origin;
  if (rawUrl !== canonical) return null;

  if (isHttps) {
    if (parsed.protocol !== "https:" || parsed.port !== "") return null;
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (
      !bareHost ||
      bareHost.startsWith(".") ||
      bareHost.endsWith(".") ||
      bareHost.includes("..")
    ) {
      return null;
    }
    if (bareHost === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => bareHost.endsWith(s))) {
      return null;
    }
    if (isIP(bareHost) !== 0) {
      return isBlockedAddress(bareHost) ? null : parsed;
    }
    const labels = bareHost.split(".");
    if (labels.length < 2) return null;
    for (const label of labels) {
      if (label.startsWith("xn--") || !DNS_LABEL_RE.test(label)) return null;
    }
    return parsed;
  }
  if (parsed.protocol !== "http:" || parsed.port === "") return null;
  return parsed;
}

type Env = Record<string, string | undefined>;

export interface ConsoleOidcConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  readonly jwksUrl?: string | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  /** Maximum permitted access token lifetime in seconds (`60..3600`, default `3600`). */
  readonly maxTokenTtlSeconds?: number | undefined;
  /** `${orgId}\0${canonicalStoreId}` to lower-cased tenant UUID. */
  readonly bindings: ReadonlyMap<string, string>;
}

export type ConsoleOidcConfigResult =
  | { readonly ok: true; readonly config: ConsoleOidcConfig }
  | { readonly ok: false; readonly error: string };

export interface ConsoleOidcOptions {
  /** Skips the remote JWKS fetch when provided. */
  readonly jwks?: JWTVerifyGetKey;
  /**
   * Replaces the JWKS transport entirely (tests, bespoke egress). When omitted, an `https:` issuer is fetched
   * through a DNS-pinned client that refuses any non-public address, and an explicitly opted-in loopback
   * dev/test issuer uses `fetch`.
   */
  readonly fetchJwks?: typeof fetch;
  /** DNS resolver for the pinned JWKS client. Defaults to `dns.lookup(all)`. Ignored with `fetchJwks`. */
  readonly resolveHost?: HostResolver;
}

export function consoleOidcMode(env: Env): "off" | "on" | "invalid" {
  const flag = Object.prototype.hasOwnProperty.call(env, "CONSOLE_OIDC_ENABLED")
    ? env.CONSOLE_OIDC_ENABLED
    : undefined;
  if (flag === undefined || flag === "" || flag === "false") return "off";
  return flag === "true" ? "on" : "invalid";
}

/**
 * Refuses ambiguous admin authentication startup where both Console OIDC and static admin secret
 * environment variables are configured simultaneously on the same admin surface.
 */
export function assertUnambiguousAdminAuthMode(
  env: Env,
  staticSecretEnvKeys: readonly string[],
): { readonly mode: "oidc" | "static" | "none"; readonly activeStaticKeys: readonly string[] } {
  const oidcMode = consoleOidcMode(env);
  if (oidcMode === "invalid") {
    throw new Error("Invalid CONSOLE_OIDC_ENABLED");
  }
  const activeStaticKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const key of staticSecretEnvKeys) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      activeStaticKeys.push(key);
    }
  }
  if (oidcMode === "on" && activeStaticKeys.length > 0) {
    throw new Error(
      `CONSOLE_OIDC_ENABLED=true cannot be combined with static admin tokens (${activeStaticKeys.join(", ")})`,
    );
  }
  if (oidcMode === "on") {
    return { mode: "oidc", activeStaticKeys: Object.freeze([]) };
  }
  if (activeStaticKeys.length > 0) {
    return { mode: "static", activeStaticKeys: Object.freeze(activeStaticKeys) };
  }
  return { mode: "none", activeStaticKeys: Object.freeze([]) };
}

const deny = (status: AdminDenial["status"], error: string): AdminDenial => ({
  kind: "denied",
  status,
  error,
});

function loopbackAllowed(env: Env): boolean {
  if (env.NODE_ENV === "production") return false;
  return env.NODE_ENV === "test" || env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP === "true";
}

function parseBindings(raw: string | undefined): Map<string, string> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_STORE_BINDINGS) {
    return null;
  }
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
    const key = `${orgId}\0${canonicalStoreKeyPart(storeId)}`;
    if (bindings.has(key)) return null;
    bindings.set(key, tenantId.toLowerCase());
  }
  return bindings;
}

function canonicalizeBindingsMap(raw: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const [key, tenantId] of raw) {
    const parts = key.split("\0");
    if (parts.length !== 2) {
      throw new Error("Invalid Console OIDC store binding key format.");
    }
    const [orgId, storeId] = parts as [string, string];
    if (!IDENTIFIER.test(orgId) || !IDENTIFIER.test(storeId)) {
      throw new Error("Invalid Console OIDC store binding identifier.");
    }
    if (!UUID.test(tenantId)) {
      throw new Error("Console OIDC store binding tenantId must be a valid UUID.");
    }
    const canonicalKey = `${orgId}\0${canonicalStoreKeyPart(storeId)}`;
    if (out.has(canonicalKey)) {
      throw new Error("Duplicate Console OIDC store binding after UUID canonicalization.");
    }
    out.set(canonicalKey, tenantId.toLowerCase());
  }
  return out;
}

function parseMaxTokenTtlSeconds(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return DEFAULT_MAX_TOKEN_TTL_SECONDS;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_TOKEN_TTL_SECONDS ||
    parsed > DEFAULT_MAX_TOKEN_TTL_SECONDS
  ) {
    return null;
  }
  return parsed;
}

export function validateConsoleOidcConfig(env: Env): ConsoleOidcConfigResult {
  const bad = { ok: false, error: "console_oidc_unconfigured" } as const;
  const allowLoopbackHttp = loopbackAllowed(env);

  const issuerValue = env.CONSOLE_OIDC_ISSUER;
  const issuer = parseStrictCanonicalEndpointUrl(issuerValue, { allowLoopbackHttp });
  if (!issuer || !issuerValue || issuer.origin !== issuerValue) return bad;

  const audienceValue = env.CONSOLE_OIDC_AUDIENCE;
  const audience = parseStrictCanonicalEndpointUrl(audienceValue, { allowLoopbackHttp });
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
  if (typeof clientId !== "string" || !IDENTIFIER.test(clientId)) return bad;

  let jwksUrl: string | undefined;
  const rawJwksUrl = env.CONSOLE_OIDC_JWKS_URL;
  if (rawJwksUrl !== undefined && rawJwksUrl !== "") {
    const parsedJwks = parseStrictCanonicalEndpointUrl(rawJwksUrl, { allowLoopbackHttp });
    if (!parsedJwks || parsedJwks.origin !== issuer.origin) return bad;
    jwksUrl = parsedJwks.href;
  }

  const maxTokenTtlSeconds = parseMaxTokenTtlSeconds(env.CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS);
  if (maxTokenTtlSeconds === null) return bad;

  const bindings = parseBindings(env.CONSOLE_OIDC_STORE_BINDINGS_JSON);
  if (!bindings) return bad;
  return {
    ok: true,
    config: {
      issuer: issuerValue,
      audience: audienceValue,
      clientId,
      ...(jwksUrl !== undefined ? { jwksUrl } : {}),
      ...(allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
      maxTokenTtlSeconds,
      bindings,
    },
  };
}

class JwksUnavailableError extends Error {}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const defaultResolveHost: HostResolver = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.flatMap((record) =>
    record.family === 4 || record.family === 6
      ? [{ address: record.address, family: record.family } as const]
      : [],
  );
};

/** The slice of `https.request` the pinned client uses; injectable so tests need no sockets. */
export type HttpsTransport = (
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest;

/** Resolves `host`, rejecting as soon as `signal` aborts so a stalled resolver cannot outlive the deadline. */
function resolveWithin(
  resolveHost: HostResolver,
  host: string,
  signal: AbortSignal | undefined,
): Promise<readonly ResolvedAddress[]> {
  if (!signal) return resolveHost(host);
  if (signal.aborted) return Promise.reject(new JwksUnavailableError());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new JwksUnavailableError());
    signal.addEventListener("abort", onAbort, { once: true });
    resolveHost(host)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * `fetch` replacement for a public `https:` issuer. DNS is resolved once, every answer must be a public unicast
 * address with a matching IP family (one blocked or mismatched answer fails closed), and the socket may then only
 * connect to those verified addresses, so a rebinding resolver cannot swap in an internal IP between check and
 * connect. The caller's `signal` bounds DNS, the request and the body stream together.
 */
export function pinnedJwksFetch(
  resolveHost: HostResolver,
  transport: HttpsTransport = httpsRequest,
): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = parseStrictCanonicalEndpointUrl(rawUrl, {
      maxLength: 1024,
      allowLoopbackHttp: false,
    });
    if (!url || url.protocol !== "https:") {
      throw new JwksUnavailableError("Invalid HTTPS JWKS URL");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const literal = isIP(host);
    const addresses: readonly ResolvedAddress[] =
      literal === 4 || literal === 6
        ? [{ address: host, family: literal }]
        : await resolveWithin(resolveHost, host, signal);
    if (
      signal?.aborted ||
      addresses.length === 0 ||
      addresses.some(
        (entry) =>
          (entry.family !== 4 && entry.family !== 6) ||
          isIP(entry.address) !== entry.family ||
          isBlockedAddress(entry.address),
      )
    ) {
      throw new JwksUnavailableError("Blocked or empty JWKS address");
    }
    return new Promise<Response>((resolve, reject) => {
      const req = transport(
        {
          method: "GET",
          protocol: "https:",
          host,
          port: 443,
          path: url.pathname,
          agent: false,
          rejectUnauthorized: true,
          ...(literal === 0 ? { servername: host } : {}),
          lookup: createPinnedLookup(addresses),
          ...(signal ? { signal } : {}),
          headers: { accept: "application/json", "user-agent": "archway-convert-api" },
        },
        (res) => {
          const teardown = (): void => {
            res.on("error", () => {});
            res.destroy();
            req.destroy();
          };
          if (signal?.aborted) {
            teardown();
            reject(new JwksUnavailableError("Aborted"));
            return;
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599 || NULL_BODY_STATUSES.has(status)) {
            teardown();
            resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 }));
            return;
          }
          const headers = new Headers();
          const rawContentType = res.headers["content-type"];
          if (typeof rawContentType === "string") {
            headers.set("content-type", rawContentType);
          }
          const rawContentLength = res.headers["content-length"];
          if (rawContentLength !== undefined) {
            const trimmed =
              typeof rawContentLength === "string" ? rawContentLength.trim() : undefined;
            if (!trimmed || !/^\d+$/.test(trimmed) || Number(trimmed) > JWKS_MAX_BYTES) {
              teardown();
              resolve(new Response(null, { status: 413, headers }));
              return;
            }
            headers.set("content-length", trimmed);
          }
          // Discard redirects / error responses before the stream adapter starts forwarding bytes.
          if (status >= 300) {
            teardown();
            resolve(new Response(null, { status, headers }));
            return;
          }
          if (signal && !res.destroyed) {
            const onAbort = (): void => {
              teardown();
            };
            const cleanup = (): void => {
              signal.removeEventListener("abort", onAbort);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            res.once("close", cleanup);
            res.once("end", cleanup);
          }
          resolve(
            new Response(Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, {
              status,
              headers,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  };
}

function defaultJwksFetch(
  jwksUrl: URL,
  allowLoopbackHttp: boolean,
  resolveHost: HostResolver | undefined,
): typeof fetch {
  if (jwksUrl.protocol === "https:") {
    return pinnedJwksFetch(resolveHost ?? defaultResolveHost);
  }
  if (!allowLoopbackHttp) {
    throw new Error("Non-HTTPS JWKS URL requires explicit allowLoopbackHttp.");
  }
  return fetch;
}

interface JwksEntry {
  readonly set: JWTVerifyGetKey;
  readonly fetchedAt: number;
}

async function readCapped(response: Response, limit: number): Promise<string | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!/^\d+$/.test(trimmed) || Number(trimmed) > limit) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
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

function remoteKeys(jwksEndpoint: string, doFetch: typeof fetch): JWTVerifyGetKey {
  let cached: JwksEntry | undefined;
  let inflight: Promise<JwksEntry> | undefined;
  let lastAttempt: number | undefined;

  async function fetchJwks(): Promise<JwksEntry> {
    try {
      const response = await doFetch(jwksEndpoint, {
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

function hasSafeProtectedHeader(header: JWSHeaderParameters): boolean {
  if (!Object.keys(header).every((k) => ALLOWED_JWT_HEADER_KEYS.has(k))) return false;
  if (header.alg !== "RS256") return false;
  if (
    typeof header.kid !== "string" ||
    !header.kid.trim() ||
    header.kid.trim() !== header.kid ||
    header.kid.length > 256
  ) {
    return false;
  }
  if (
    header.typ !== undefined &&
    (typeof header.typ !== "string" || !ALLOWED_JWT_TYPES.has(header.typ.toLowerCase()))
  ) {
    return false;
  }
  return true;
}

/**
 * Binds the token to this Console client. At least one of `azp` / `client_id` must be present, and every
 * present one must be a string equal to the configured client id.
 */
function clientBound(payload: JWTPayload, clientId: string): boolean {
  const claims = [payload.azp, payload.client_id].filter((value) => value !== undefined);
  return (
    claims.length > 0 && claims.every((value) => typeof value === "string" && value === clientId)
  );
}

function bind(
  payload: JWTPayload,
  config: ConsoleOidcConfig,
  canonicalBindings: ReadonlyMap<string, string>,
) {
  const { sub } = payload;
  if (typeof sub !== "string" || !SUBJECT.test(sub)) return deny(401, "unauthorized");
  // Single-store JWT invariant: plural `store_ids` claims are strictly forbidden.
  if (payload.store_ids !== undefined) return deny(403, "forbidden");
  if (!clientBound(payload, config.clientId)) return deny(403, "forbidden");
  if (payload.actor_kind !== "person") return deny(403, "forbidden");
  const {
    org_id: orgId,
    org_role: orgRole,
    store_id: rawStoreId,
    store_role: rawStoreRole,
    commerce_org_id: rawCommerceOrgId,
  } = payload;
  if (typeof orgId !== "string" || !IDENTIFIER.test(orgId)) return deny(403, "forbidden");
  if (!isOperatorRole(orgRole)) return deny(403, "forbidden");
  if (
    rawStoreRole !== undefined &&
    (typeof rawStoreRole !== "string" || !LOCAL_ROLE.test(rawStoreRole))
  ) {
    return deny(403, "forbidden");
  }
  if (
    rawCommerceOrgId !== undefined &&
    (typeof rawCommerceOrgId !== "string" || !UUID.test(rawCommerceOrgId))
  ) {
    return deny(403, "forbidden");
  }
  if (rawStoreId === undefined) {
    // `store_role` without a verified `store_id` is malformed; otherwise require explicit store selection.
    return rawStoreRole !== undefined
      ? deny(403, "forbidden")
      : deny(403, "store_selection_required");
  }
  if (typeof rawStoreId !== "string" || !IDENTIFIER.test(rawStoreId)) return deny(403, "forbidden");
  const storeId = canonicalStoreKeyPart(rawStoreId);
  const tenantId = canonicalBindings.get(`${orgId}\0${storeId}`);
  if (!tenantId) return deny(403, "forbidden");
  const actor = `console:${sub}`;
  if (scanForSecretsOrPii({ actor }).length > 0) return deny(403, "forbidden");
  return { actor, allowedTenantIds: [tenantId], actorKind: "person" } as const;
}

/**
 * Builds the resolver the admin middleware calls with the presented bearer token. The result is either the
 * single-tenant principal bound to the token's `(org_id, store_id)` or a structured fail-closed denial.
 */
export function createConsoleOidcResolver(
  config: ConsoleOidcConfig,
  options: ConsoleOidcOptions = {},
): AdminSessionResolver {
  const allowLoopbackHttp = config.allowLoopbackHttp === true;
  const parsedIssuer = parseStrictCanonicalEndpointUrl(config.issuer, { allowLoopbackHttp });
  if (!parsedIssuer || parsedIssuer.origin !== config.issuer) {
    throw new Error("Invalid Console OIDC issuer URL.");
  }
  const parsedAudience = parseStrictCanonicalEndpointUrl(config.audience, { allowLoopbackHttp });
  if (!parsedAudience) {
    throw new Error("Invalid Console OIDC audience URL.");
  }
  const canonicalAudience =
    parsedAudience.pathname === "/"
      ? parsedAudience.origin
      : `${parsedAudience.origin}${parsedAudience.pathname}`;
  if (
    config.audience !== canonicalAudience ||
    parsedAudience.pathname.includes("//") ||
    (parsedAudience.pathname !== "/" && parsedAudience.pathname.endsWith("/"))
  ) {
    throw new Error("Invalid canonical Console OIDC audience URL.");
  }
  if (!IDENTIFIER.test(config.clientId)) {
    throw new Error("Invalid Console OIDC clientId.");
  }
  const maxTokenTtlSeconds = config.maxTokenTtlSeconds ?? DEFAULT_MAX_TOKEN_TTL_SECONDS;
  if (
    !Number.isSafeInteger(maxTokenTtlSeconds) ||
    maxTokenTtlSeconds < MIN_TOKEN_TTL_SECONDS ||
    maxTokenTtlSeconds > DEFAULT_MAX_TOKEN_TTL_SECONDS
  ) {
    throw new Error(
      `Invalid maxTokenTtlSeconds (must be integer ${MIN_TOKEN_TTL_SECONDS}..${DEFAULT_MAX_TOKEN_TTL_SECONDS}).`,
    );
  }
  const jwksEndpoint = config.jwksUrl ?? `${config.issuer}/.well-known/jwks.json`;
  const parsedJwksUrl = parseStrictCanonicalEndpointUrl(jwksEndpoint, { allowLoopbackHttp });
  if (!parsedJwksUrl || parsedJwksUrl.origin !== parsedIssuer.origin) {
    throw new Error("Console OIDC jwksUrl must be canonical and share the exact issuer origin.");
  }
  const canonicalBindings = canonicalizeBindingsMap(config.bindings);
  const keys =
    options.jwks ??
    remoteKeys(
      parsedJwksUrl.href,
      options.fetchJwks ?? defaultJwksFetch(parsedJwksUrl, allowLoopbackHttp, options.resolveHost),
    );
  return async (token) => {
    if (token.length > MAX_TOKEN_CHARS) return deny(401, "unauthorized");
    try {
      const { payload, protectedHeader } = await jwtVerify(token, keys, {
        algorithms: ["RS256"],
        issuer: config.issuer,
        audience: config.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ["exp", "iat"],
      });
      if (!hasSafeProtectedHeader(protectedHeader)) return deny(401, "unauthorized");
      const nowSec = Date.now() / 1000;
      const { exp, iat, nbf, aud, jti } = payload;
      if (
        !Number.isFinite(nowSec) ||
        typeof exp !== "number" ||
        !Number.isSafeInteger(exp) ||
        exp <= nowSec - CLOCK_TOLERANCE_SECONDS ||
        exp - nowSec > maxTokenTtlSeconds + CLOCK_TOLERANCE_SECONDS ||
        typeof iat !== "number" ||
        !Number.isSafeInteger(iat) ||
        iat > nowSec + CLOCK_TOLERANCE_SECONDS ||
        exp <= iat ||
        exp - iat > maxTokenTtlSeconds ||
        (nbf !== undefined &&
          (typeof nbf !== "number" ||
            !Number.isSafeInteger(nbf) ||
            nbf > nowSec + CLOCK_TOLERANCE_SECONDS ||
            exp <= nbf ||
            exp - nbf > maxTokenTtlSeconds)) ||
        (jti !== undefined && (typeof jti !== "string" || !IDENTIFIER.test(jti)))
      ) {
        return deny(401, "unauthorized");
      }
      if (
        Array.isArray(aud)
          ? aud.length === 0 ||
            !aud.every((v): v is string => typeof v === "string" && v.length > 0) ||
            !aud.includes(config.audience)
          : aud !== config.audience
      )
        return deny(401, "unauthorized");
      return bind(payload, config, canonicalBindings);
    } catch (error) {
      return error instanceof JwksUnavailableError
        ? deny(503, "console_oidc_unavailable")
        : deny(401, "unauthorized");
    }
  };
}
