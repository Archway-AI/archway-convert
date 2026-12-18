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
} from "jose";
import type { AdminDenial, AdminSessionResolver } from "./admin-auth.ts";
import {
  parseLeadTargetUrl,
  type HostResolver,
  type ResolvedAddress,
} from "./routes/promo-leads.ts";

const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const SUBJECT = /^[A-Za-z0-9._:-]{1,120}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TOKEN_CHARS = 8192;
const CLOCK_TOLERANCE_SECONDS = 30;
const JWKS_TIMEOUT_MS = 5000;
const JWKS_MAX_BYTES = 256 * 1024;
export const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_MAX_AGE_MS = 10 * 60_000;
function isOperatorRole(value: unknown): value is "owner" | "admin" {
  return value === "owner" || value === "admin";
}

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
  /** Skips the remote JWKS fetch when provided. */
  readonly jwks?: JWTVerifyGetKey;
  /**
   * Replaces the JWKS transport entirely (tests, bespoke egress). When omitted, an `https:` issuer is fetched
   * through a DNS-pinned client that refuses any non-public address, and a loopback dev issuer uses `fetch`.
   */
  readonly fetchJwks?: typeof fetch;
  /** DNS resolver for the pinned JWKS client. Defaults to `dns.lookup(all)`. Ignored with `fetchJwks`. */
  readonly resolveHost?: HostResolver;
}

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
 * address (one blocked answer fails the whole lookup, closed), and the socket may then only connect to those
 * verified addresses, so a rebinding resolver cannot swap in an internal IP between the check and the connect.
 * The caller's `signal` bounds DNS, the request and the body stream together.
 */
export function pinnedJwksFetch(
  resolveHost: HostResolver,
  transport: HttpsTransport = httpsRequest,
): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    const literal = isIP(host);
    const addresses: readonly ResolvedAddress[] =
      literal === 4 || literal === 6
        ? [{ address: host, family: literal }]
        : await resolveWithin(resolveHost, host, signal);
    if (
      signal?.aborted ||
      addresses.length === 0 ||
      addresses.some((entry) => isBlockedAddress(entry.address))
    ) {
      throw new JwksUnavailableError();
    }
    return new Promise<Response>((resolve, reject) => {
      const req = transport(
        {
          method: "GET",
          protocol: "https:",
          host,
          port: url.port === "" ? 443 : Number(url.port),
          path: `${url.pathname}${url.search}`,
          agent: false,
          rejectUnauthorized: true,
          ...(literal === 0 ? { servername: host } : {}),
          lookup: createPinnedLookup(addresses),
          ...(signal ? { signal } : {}),
          headers: { accept: "application/json", "user-agent": "archway-convert-api" },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599 || NULL_BODY_STATUSES.has(status)) {
            res.destroy();
            resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 }));
            return;
          }
          const headers = new Headers();
          for (const name of ["content-length", "content-type"] as const) {
            const value = res.headers[name];
            if (typeof value === "string") headers.set(name, value);
          }
          // Discard unusable responses before the stream adapter starts forwarding bytes.
          if (status >= 300 || Number(headers.get("content-length")) > JWKS_MAX_BYTES) {
            res.destroy();
            resolve(new Response(null, { status, headers }));
            return;
          }
          if (signal) {
            const onAbort = (): void => {
              req.destroy();
              res.destroy();
            };
            signal.addEventListener("abort", onAbort, { once: true });
            res.once("close", () => signal.removeEventListener("abort", onAbort));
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

function defaultJwksFetch(issuer: string, resolveHost: HostResolver | undefined): typeof fetch {
  return new URL(issuer).protocol === "https:"
    ? pinnedJwksFetch(resolveHost ?? defaultResolveHost)
    : fetch;
}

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

function remoteKeys(issuer: string, doFetch: typeof fetch): JWTVerifyGetKey {
  let cached: JwksEntry | undefined;
  let inflight: Promise<JwksEntry> | undefined;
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

function bind(payload: JWTPayload, config: ConsoleOidcConfig) {
  const { sub } = payload;
  if (typeof sub !== "string" || !SUBJECT.test(sub)) return deny(401, "unauthorized");
  if (payload.actor_kind !== "person") return deny(403, "forbidden");
  if (!clientBound(payload, config.clientId)) return deny(403, "forbidden");
  const { org_id: orgId, org_role: orgRole, store_id: storeId } = payload;
  if (typeof orgId !== "string" || !IDENTIFIER.test(orgId)) return deny(403, "forbidden");
  if (!isOperatorRole(orgRole)) return deny(403, "forbidden");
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
  const keys =
    options.jwks ??
    remoteKeys(
      config.issuer,
      options.fetchJwks ?? defaultJwksFetch(config.issuer, options.resolveHost),
    );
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
