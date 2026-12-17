export interface EdgeTargeting {
  utm?: Readonly<Record<string, readonly string[]>>;
  countries?: readonly string[];
  devices?: readonly ("mobile" | "tablet" | "desktop")[];
  referrerHosts?: readonly string[];
}

export interface EdgeVariant {
  variantKey: string;
  weight: number;
  rewritePathname: string;
  isHoldout?: boolean;
}

interface Experiment {
  experimentKey: string;
  canonicalVariantKey: string;
  variants: readonly EdgeVariant[];
}

export type EdgeRoute = {
  pathname: string;
  pageKey: string;
  targeting?: EdgeTargeting;
} & (Experiment | { rewritePathname: string });

export interface EdgeExposure {
  experimentKey: string;
  variantKey: string;
  isHoldout: boolean;
  /** Unix seconds */
  issuedAt: number;
}

interface Tenant {
  tenantSecret: string;
  tenantId: string;
}

export interface EdgeMiddlewareOptions extends Tenant {
  routes: readonly EdgeRoute[];
  cookieName?: string;
  cookieDomain?: string;
  maxAgeSeconds?: number;
  allowQaPin?: boolean;
  qaPreviewSecret?: string;
  timeoutMs?: number;
  fetchRemoteDecision?: (
    request: Request,
    signal: AbortSignal,
    route: EdgeRoute,
    subjectToken: string,
  ) => Promise<{ variantKey: string } | null>;
  onExposure?: (exposure: EdgeExposure) => void;
}

interface DecisionFields {
  responseHeaders: Headers;
  qaPinned: boolean;
  failOpen: boolean;
  bucket?: number;
  variantKey?: string;
  signedExposureHandoff?: string;
}
export type EdgeDecision = DecisionFields &
  ({ action: "pass" } | { action: "rewrite"; rewritePathname: string });

const encoder = new TextEncoder();
const keyPattern = /^[a-zA-Z0-9_.-]+$/;

function validateField(value: string) {
  if (!value.trim() || value.includes("\0")) throw new Error("Invalid HMAC field");
}

function hmac(secret: string, fields: string[]): Promise<ArrayBuffer>;
function hmac(secret: string, fields: string[], signature: string): Promise<boolean>;
async function hmac(secret: string, fields: string[], signature?: string) {
  validateField(secret);
  fields.forEach(validateField);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const message = encoder.encode(fields.join("\0"));
  if (signature !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(signature)) return false;
    const bytes = Uint8Array.from(signature.match(/../g)!, (pair) => Number.parseInt(pair, 16));
    return crypto.subtle.verify("HMAC", key, bytes, message);
  }
  return crypto.subtle.sign("HMAC", key, message);
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function signQaPreview(secret: string, tenantId: string, pin: string) {
  return hex(await hmac(secret, ["qa", tenantId, pin]));
}

function exposureFrame(tenantId: string, subjectToken: string, payload: string) {
  return ["landing-exposure-v1", tenantId, subjectToken, payload];
}

export async function verifyExposureHandoff(
  token: string,
  identity: Tenant & { subjectToken: string },
): Promise<EdgeExposure | null> {
  const [experimentKey, variantKey, flag, time, signature, ...rest] = token.split("~");
  if (
    !experimentKey ||
    !variantKey ||
    !keyPattern.test(experimentKey) ||
    !keyPattern.test(variantKey) ||
    !time ||
    !/^\d+$/.test(time) ||
    !signature ||
    rest.length ||
    (flag !== "0" && flag !== "1") ||
    !Number.isSafeInteger(Number(time))
  )
    return null;
  const payload = token.slice(0, token.lastIndexOf("~"));
  if (
    !(await hmac(
      identity.tenantSecret,
      exposureFrame(identity.tenantId, identity.subjectToken, payload),
      signature,
    ))
  )
    return null;
  return { experimentKey, variantKey, isHoldout: flag === "1", issuedAt: Number(time) };
}

function matches(target: EdgeTargeting, url: URL, headers: Headers) {
  for (const [name, allowed] of Object.entries(target.utm ?? {})) {
    const value = url.searchParams.get("utm_" + name);
    if (allowed.length && (!value || !allowed.includes(value))) return false;
  }
  const country = headers.get("x-vercel-ip-country") ?? headers.get("cf-ipcountry");
  if (
    target.countries?.length &&
    !target.countries.some((code) => code.toUpperCase() === country?.toUpperCase())
  )
    return false;
  if (target.devices?.length) {
    const ua = headers.get("user-agent");
    if (!ua) return false;
    const device = /ipad|tablet|android(?!.*mobile)/i.test(ua)
      ? "tablet"
      : /mobile|iphone/i.test(ua)
        ? "mobile"
        : "desktop";
    if (!target.devices.includes(device)) return false;
  }
  if (target.referrerHosts?.length) {
    const ref = headers.get("referer");
    if (!ref || !URL.canParse(ref)) return false;
    const source = new URL(ref);
    if (
      !["http:", "https:"].includes(source.protocol) ||
      !target.referrerHosts.some((host) => host.toLowerCase() === source.hostname)
    )
      return false;
  }
  return true;
}

function validatePath(path: string) {
  if (
    !/^\/(?!\/)/.test(path) ||
    /[?#\\\s]/.test(path) ||
    new URL(path, "https://example.org").pathname !== path
  )
    throw new Error("Expected a normalized absolute pathname");
}

function validateRoute(route: EdgeRoute) {
  validatePath(route.pathname);
  if (!keyPattern.test(route.pageKey)) throw new Error("Invalid page key");
  if ("rewritePathname" in route) return validatePath(route.rewritePathname);
  const keys = new Set<string>();
  let total = 0;
  for (const variant of route.variants) {
    validatePath(variant.rewritePathname);
    if (
      !keyPattern.test(variant.variantKey) ||
      keys.has(variant.variantKey) ||
      !Number.isInteger(variant.weight) ||
      variant.weight < 0
    )
      throw new Error("Invalid experiment variant");
    keys.add(variant.variantKey);
    total += variant.weight;
  }
  if (
    !keyPattern.test(route.experimentKey) ||
    total !== 100 ||
    !keys.has(route.canonicalVariantKey)
  )
    throw new Error("Invalid edge experiment");
}

function pass(failOpen = false): EdgeDecision {
  return { action: "pass", failOpen, qaPinned: false, responseHeaders: new Headers() };
}

async function remoteDecision(
  fetchDecision: NonNullable<EdgeMiddlewareOptions["fetchRemoteDecision"]>,
  timeout: number,
  request: Request,
  route: EdgeRoute,
  subject: string,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Remote decision timed out"));
      controller.abort();
    }, timeout);
  });
  try {
    return await Promise.race([
      deadline,
      fetchDecision(request, controller.signal, route, subject),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function previewVariant(
  { allowQaPin, qaPreviewSecret, tenantId }: EdgeMiddlewareOptions,
  { experimentKey, variants }: Experiment,
  url: URL,
) {
  const pin = url.searchParams.get("experiment");
  if (!pin) return undefined;
  const variant = variants.find((v) => pin === experimentKey + ":" + v.variantKey);
  if (!variant || allowQaPin === true) return variant;
  const signature = url.searchParams.get("qaSignature");
  if (!signature || !qaPreviewSecret) return undefined;
  return (await hmac(qaPreviewSecret, ["qa", tenantId, pin], signature)) ? variant : undefined;
}

async function assignLocal(
  { tenantSecret, tenantId }: Tenant,
  { experimentKey, variants }: Experiment,
  subject: string,
) {
  const digest = await hmac(tenantSecret, ["bucket", tenantId, experimentKey, subject]);
  const bucket = Number(new DataView(digest).getBigUint64(0, false) % 100n);
  let cursor = 0;
  for (const variant of variants) {
    cursor += variant.weight;
    if (bucket < cursor) return { bucket, variant };
  }
  throw new Error("Invalid bucket allocation");
}

export function createConvertEdgeMiddleware(options: EdgeMiddlewareOptions) {
  const {
    tenantId,
    tenantSecret,
    cookieName = "__ac_vid",
    cookieDomain,
    maxAgeSeconds,
    qaPreviewSecret,
    timeoutMs = 800,
  } = options;
  validateField(tenantId);
  validateField(tenantSecret);
  if (qaPreviewSecret !== undefined) validateField(qaPreviewSecret);
  if (
    !keyPattern.test(cookieName) ||
    (cookieDomain !== undefined && !/^\.?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(cookieDomain)) ||
    (maxAgeSeconds !== undefined && (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1))
  )
    throw new Error("Invalid visitor cookie configuration");
  if (Number.isNaN(timeoutMs)) throw new Error("Invalid decision timeout");
  const nonCanonicalPaths = new Set<string>();
  for (const route of options.routes) {
    validateRoute(route);
    if ("variants" in route) {
      for (const variant of route.variants) {
        if (variant.variantKey !== route.canonicalVariantKey)
          nonCanonicalPaths.add(variant.rewritePathname);
      }
    }
  }
  const timeout = Math.max(1, Math.min(800, timeoutMs));
  return async (request: Request): Promise<EdgeDecision> => {
    if (request.method !== "GET" && request.method !== "HEAD") return pass();
    const url = new URL(request.url);
    const route = options.routes.find(
      (candidate) =>
        candidate.pathname === url.pathname &&
        matches(candidate.targeting ?? {}, url, request.headers),
    );
    if (!route || request.method === "HEAD") {
      const decision = pass();
      if (!route && nonCanonicalPaths.has(url.pathname))
        decision.responseHeaders.set("x-robots-tag", "noindex");
      return decision;
    }
    const responseHeaders = new Headers({
      "x-convert-page-key": route.pageKey,
      "cache-control": "private, no-store",
      vary: "Cookie, X-Vercel-IP-Country, CF-IPCountry, User-Agent, Referer",
    });
    const base = { action: "rewrite", responseHeaders, qaPinned: false, failOpen: false } as const;
    if ("rewritePathname" in route) return { ...base, rewritePathname: route.rewritePathname };

    const { experimentKey, variants } = route;
    const preview = await previewVariant(options, route, url);
    const qaPinned = preview !== undefined;
    const prefix = cookieName + "=";
    const existing = request.headers
      .get("cookie")
      ?.split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith(prefix))
      ?.slice(prefix.length);
    const subject = existing && /^[\w.-]{1,256}$/.test(existing) ? existing : crypto.randomUUID();
    let selected = preview;
    let bucket: number | undefined;
    if (!selected && options.fetchRemoteDecision) {
      try {
        const remote = await remoteDecision(
          options.fetchRemoteDecision,
          timeout,
          request,
          route,
          subject,
        );
        if (remote !== null) {
          selected = variants.find((v) => v.variantKey === remote.variantKey);
          if (!selected) return pass(true);
        }
      } catch {
        return pass(true);
      }
    }
    if (!selected) {
      const local = await assignLocal(options, route, subject);
      selected = local.variant;
      bucket = local.bucket;
    }
    const { variantKey, rewritePathname, isHoldout = false } = selected;
    responseHeaders.set("x-convert-variant", variantKey);
    responseHeaders.set("x-convert-experiment", experimentKey);
    if (qaPinned || variantKey !== route.canonicalVariantKey)
      responseHeaders.set("x-robots-tag", "noindex");
    const decision = {
      ...base,
      rewritePathname,
      variantKey,
      qaPinned,
      ...(bucket !== undefined && { bucket }),
    };
    if (qaPinned) return decision;
    if (existing !== subject) {
      responseHeaders.set(
        "set-cookie",
        prefix +
          subject +
          "; Path=/; HttpOnly; SameSite=Lax; Secure" +
          (cookieDomain ? "; Domain=" + cookieDomain : "") +
          (maxAgeSeconds ? "; Max-Age=" + maxAgeSeconds : ""),
      );
    }
    const issuedAt = Math.floor(Date.now() / 1000);
    const payload = [experimentKey, variantKey, Number(isHoldout), issuedAt].join("~");
    const signedExposureHandoff =
      payload + "~" + hex(await hmac(tenantSecret, exposureFrame(tenantId, subject, payload)));
    responseHeaders.set("x-convert-exposure", signedExposureHandoff);
    options.onExposure?.({ experimentKey, variantKey, isHoldout, issuedAt });
    return { ...decision, signedExposureHandoff };
  };
}

export function toEdgeResponseHeaders(decision: EdgeDecision): Headers {
  return new Headers(decision.responseHeaders);
}

export function createNextEdgeMiddleware(options: EdgeMiddlewareOptions) {
  const decide = createConvertEdgeMiddleware(options);
  return async (
    request: Request,
  ): Promise<{ rewriteUrl: URL | null; headers: Headers; cookies: string[] }> => {
    const decision = await decide(request);
    const headers = toEdgeResponseHeaders(decision);
    const cookie = headers.get("set-cookie");
    headers.delete("set-cookie");
    let rewriteUrl: URL | null = null;
    if (decision.action === "rewrite") {
      rewriteUrl = new URL(request.url);
      rewriteUrl.pathname = decision.rewritePathname;
    }
    return { rewriteUrl, headers, cookies: cookie ? [cookie] : [] };
  };
}
