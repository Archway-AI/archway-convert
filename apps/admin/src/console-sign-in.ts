import { createHash } from "node:crypto";
import {
  CONSOLE_SIGN_IN_ERROR_HEADER,
  createConsoleSignIn,
  type ConsoleSignIn,
} from "@archwayai/console-kit/sign-in";
import { parseBasePath } from "./chrome";
import {
  ADMIN_RESPONSE_HEADERS,
  parseStrictCanonicalEndpointUrl,
  UUID,
  type HostResolver,
} from "./http";

export const SIGN_IN_START_PATH = "/auth/start";
export const SIGN_IN_CALLBACK_PATH = "/auth/callback";
export const SIGN_OUT_PATH = "/auth/sign-out";

const RETURN_PATH_RE = /^\/(?!\/)[^\s\p{Cc}\\]*$/u;
const MAX_RETURN_PATH = 1_024;
const MIN_COOKIE_KEY_BYTES = 32;
/** Answers that say Console is busy, which the kit takes for a refusal of the person. */
const BUSY_STATUSES = new Set([408, 425, 429]);

export interface ConvertOidcSettings {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  readonly jwksUrl?: string | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly maxTokenTtlSeconds?: number | undefined;
  readonly bindings: ReadonlyMap<string, string>;
}

export interface ConsoleBrowserSignInConfig {
  readonly oidc: ConvertOidcSettings;
  readonly adminOrigin: string;
  readonly basePath: string;
  readonly redirectUri: string;
  readonly homePath: string;
  readonly cookieKeys: readonly string[];
  readonly secure: boolean;
}

export type ConsoleBrowserSignInResolution =
  | { readonly kind: "off" }
  | { readonly kind: "invalid" }
  | { readonly kind: "on"; readonly config: ConsoleBrowserSignInConfig };

export interface ConsoleSignInRuntimeOptions {
  readonly env?: Record<string, string | undefined> | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly fetchJwks?: typeof fetch | undefined;
  readonly resolveHost?: HostResolver | undefined;
  readonly nowMs?: (() => number) | undefined;
}

/**
 * Parses `CONVERT_SIGN_IN_COOKIE_KEYS`: one or more comma-separated canonical base64 keys of at
 * least 32 random bytes each. Returns `null` when malformed.
 */
export function parseSignInCookieKeys(raw: string | undefined): readonly string[] | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parts = raw.split(",").map((entry) => entry.trim());
  if (parts.length === 0 || parts.some((entry) => entry.length === 0)) return null;
  for (const encoded of parts) {
    if (/\s/.test(encoded)) return null;
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length < MIN_COOKIE_KEY_BYTES || bytes.toString("base64") !== encoded) return null;
  }
  return parts;
}

/** Exact session cookie name sealed by `@archwayai/console-kit/sign-in` for `clientId`. */
export function consoleSessionCookieName(clientId: string, secure: boolean): string {
  const shortHash = createHash("sha256").update(clientId).digest("base64url").slice(0, 10);
  return `${secure ? "__Host-" : ""}archway-session-${shortHash}`;
}

/**
 * Whether the `Cookie` header carries the Console sign-in session cookie for `clientId`.
 * Strips only ASCII space/tab before cookie names so U+00A0 prefix spoofing never matches.
 */
export function hasConsoleSessionCookie(
  headers: Headers,
  clientId: string,
  secure: boolean,
): boolean {
  const target = consoleSessionCookieName(clientId, secure);
  const raw = headers.get("cookie");
  if (!raw) return false;
  for (const part of raw.split(";")) {
    const pair = part.replace(/^[ \t]+/, "");
    const sep = pair.indexOf("=");
    if (sep === -1) continue;
    if (pair.slice(0, sep) === target && pair.slice(sep + 1).length > 0) return true;
  }
  return false;
}

/** Whether `CONVERT_SIGN_IN_COOKIE_KEYS` is present (non-empty) in the environment. */
export function hasBrowserSignInCookieKeysEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = Object.prototype.hasOwnProperty.call(env, "CONVERT_SIGN_IN_COOKIE_KEYS")
    ? env.CONVERT_SIGN_IN_COOKIE_KEYS
    : undefined;
  return typeof raw === "string" && raw.length > 0;
}

function readConfiguredBasePath(env: Record<string, string | undefined>): string | null {
  const raw = env.NEXT_PUBLIC_CONVERT_BASE_PATH ?? env.CONVERT_ADMIN_BASE_PATH;
  return parseBasePath(raw);
}

/**
 * Resolves standalone browser Console OIDC PKCE sign-in configuration.
 * - `off` when `CONVERT_SIGN_IN_COOKIE_KEYS` is unset or empty.
 * - `invalid` when keys are set but malformed, Console OIDC is not enabled/valid, or
 *   `CONVERT_ADMIN_ORIGIN` / base path is missing or non-canonical (fail closed).
 * - `on` when all settings are valid.
 */
export function resolveBrowserSignInConfig(
  oidc: ConvertOidcSettings | null,
  env: Record<string, string | undefined> = process.env,
): ConsoleBrowserSignInResolution {
  if (!hasBrowserSignInCookieKeysEnv(env)) return { kind: "off" };
  if (!oidc) return { kind: "invalid" };
  const cookieKeys = parseSignInCookieKeys(env.CONVERT_SIGN_IN_COOKIE_KEYS);
  if (!cookieKeys) return { kind: "invalid" };
  const rawOrigin = env.CONVERT_ADMIN_ORIGIN;
  const parsedOrigin = parseStrictCanonicalEndpointUrl(rawOrigin, {
    allowLoopbackHttp: oidc.allowLoopbackHttp === true,
  });
  if (!parsedOrigin || !rawOrigin || parsedOrigin.origin !== rawOrigin) return { kind: "invalid" };
  const basePath = readConfiguredBasePath(env);
  if (basePath === null) return { kind: "invalid" };
  return {
    kind: "on",
    config: {
      oidc,
      adminOrigin: parsedOrigin.origin,
      basePath,
      redirectUri: `${parsedOrigin.origin}${basePath}${SIGN_IN_CALLBACK_PATH}`,
      homePath: basePath || "/",
      cookieKeys,
      secure: parsedOrigin.protocol === "https:",
    },
  };
}

/** The store an address names. Anything but exactly one UUID `store_id` names none. */
export function namedStore(address: URL): string | null {
  const [value, again] = address.searchParams.getAll("store_id");
  return value && again === undefined && UUID.test(value) ? value.toLowerCase() : null;
}

/** A page of Convert's own, for an answer that must show nothing of a store. */
function plainPage(
  status: number,
  title: string,
  message: string,
  links: string,
  headers = new Headers(),
): Response {
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  );
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${title}</title><style>:root{color-scheme:light dark}` +
      `body{font:100%/1.5 system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1.5rem}` +
      `</style><main><h1>${title}</h1><p>${message}</p>${links}</main></html>`,
    { status, headers },
  );
}

const attribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * The answer to a sign-in for a named store that Console did not open: it gave none, or another one. It
 * drops the session, so that nobody stays in the store they came from, and sends them nowhere by itself.
 * `asked` is the page that names the store.
 */
export function storeRefusedResponse(
  config: ConsoleBrowserSignInConfig,
  answer: Response,
  asked: URL,
): Response {
  const session = consoleSessionCookieName(config.oidc.clientId, config.secure);
  const headers = new Headers({ [CONSOLE_SIGN_IN_ERROR_HEADER]: "store_refused" });
  // The kit's answer also ends the used sign-in attempt. A session that it set is not passed on.
  for (const cookie of answer.headers.getSetCookie()) {
    if (!cookie.startsWith(`${session}=`)) headers.append("set-cookie", cookie);
  }
  headers.append("set-cookie", clearSessionCookie(config));
  const stores = new URL("/stores", config.oidc.issuer).href;
  return plainPage(
    403,
    "Console did not open this store",
    "Convert must be on for the store, and you must be an owner or admin.",
    `<p><a href="${attribute(stores)}">Choose another store in Console</a></p>` +
      `<p><a href="${attribute(asked.href)}">Try again</a></p>`,
    headers,
  );
}

/** For a frame, where no sign-in can run. It names no data. */
export function ownWindowResponse(address: string): Response {
  return plainPage(
    409,
    "Convert cannot sign in inside a frame",
    "This address names a store. Open Convert in its own window to work in it.",
    `<p><a href="${attribute(address)}" target="_blank" rel="noopener">` +
      `Open Convert in its own window</a></p>`,
  );
}

export function clearSessionCookie(config: ConsoleBrowserSignInConfig): string {
  const name = consoleSessionCookieName(config.oidc.clientId, config.secure);
  return `${name}=; Path=/; HttpOnly; SameSite=Lax${config.secure ? "; Secure" : ""}; Max-Age=0`;
}

/**
 * The page that the kit brings a person back to, or `null` when it goes home instead. The kit's own rule.
 */
export function keptReturnPath(value: string | null, origin: string): string | null {
  if (value === null || !RETURN_PATH_RE.test(value)) return null;
  const url = new URL(value, origin);
  if (url.origin !== origin || url.pathname.startsWith("//") || /%2f|%5c/i.test(url.pathname)) {
    return null;
  }
  const path = `${url.pathname}${url.search}${url.hash}`;
  return path.length > MAX_RETURN_PATH ? null : path;
}

/** Builds a safe relative `/auth/start?returnTo=...` target for an unauthenticated browser load. */
export function buildSignInStartPath(
  returnTo: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const basePath = readConfiguredBasePath(env) ?? "";
  const safeReturn =
    RETURN_PATH_RE.test(returnTo) && returnTo.length <= MAX_RETURN_PATH ? returnTo : "/";
  const fullReturn =
    basePath && !safeReturn.startsWith(`${basePath}/`) && safeReturn !== basePath
      ? safeReturn === "/"
        ? basePath
        : `${basePath}${safeReturn}`
      : safeReturn;
  return `${basePath}${SIGN_IN_START_PATH}?returnTo=${encodeURIComponent(fullReturn)}`;
}

/** Creates an `@archwayai/console-kit/sign-in` handler bound to Convert's validated OIDC config. */
export function createConvertSignIn(
  config: ConsoleBrowserSignInConfig,
  options: ConsoleSignInRuntimeOptions = {},
): ConsoleSignIn {
  const verifier =
    options.fetchJwks || options.resolveHost || options.nowMs
      ? {
          ...(options.fetchJwks ? { fetchJwks: options.fetchJwks } : {}),
          ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
          ...(options.nowMs ? { nowMs: options.nowMs } : {}),
        }
      : undefined;
  return createConsoleSignIn({
    config: {
      issuer: config.oidc.issuer,
      audience: config.oidc.audience,
      clientId: config.oidc.clientId,
      ...(config.oidc.jwksUrl ? { jwksUrl: config.oidc.jwksUrl } : {}),
      ...(config.oidc.allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
      ...(config.oidc.maxTokenTtlSeconds !== undefined
        ? { maxTokenTtlSeconds: config.oidc.maxTokenTtlSeconds }
        : {}),
      storeScope: "required",
      allowedActorKinds: ["person"],
      allowedRoles: ["owner", "admin"],
      bindings: config.oidc.bindings,
    },
    redirectUri: config.redirectUri,
    cookieKeys: config.cookieKeys,
    homePath: config.homePath,
    fetch: async (input, init) => {
      const answer = await (options.fetch ?? fetch)(input, init);
      if (!BUSY_STATUSES.has(answer.status)) return answer;
      await answer.body?.cancel().catch(() => {});
      throw new Error(`Console is busy (${answer.status})`);
    },
    ...(verifier ? { verifier } : {}),
  });
}

/**
 * Reads and verifies the sealed Console session cookie from a Route Handler `Request` or a
 * Next.js Server Component `Headers` map, returning `Bearer <jwt>` or `null`.
 */
export async function readConsoleSessionAccessToken(
  requestOrHeaders: Request | Headers,
  config: ConsoleBrowserSignInConfig,
  options: ConsoleSignInRuntimeOptions = {},
): Promise<string | null> {
  const request =
    requestOrHeaders instanceof Request
      ? requestOrHeaders
      : new Request(`${config.adminOrigin}${config.homePath}`, {
          method: "GET",
          headers: requestOrHeaders,
        });
  const session = await createConvertSignIn(config, options).read(request);
  return session ? `Bearer ${session.accessToken}` : null;
}

export function signInUnavailableResponse(): Response {
  return Response.json(
    { error: "console_oidc_unconfigured" },
    { status: 503, headers: ADMIN_RESPONSE_HEADERS },
  );
}

export function signInDisabledResponse(): Response {
  return Response.json({ error: "not_found" }, { status: 404, headers: ADMIN_RESPONSE_HEADERS });
}
