import {
  computeProfileDigest,
  parseConvertProfile,
  planProfileDiff,
  type ConvertProfile,
} from "@archwayai/convert-config";
import {
  authorizeAdminAuthorization,
  authorizeAdminRequest,
  adminAuthMode,
  gatewayTenantMismatch,
  isShopifyPrincipal,
  requestedTenantId,
  type AdminPrincipal,
} from "./auth";
import { sample } from "./sample";
import {
  crossOrigin,
  DIGEST,
  gatewayAuthorization,
  isUpstreamStoreSelectionRequired,
  readJsonBodyWithLimit,
  rejectDualCredentials,
  SLUG,
  trustedEndpoint,
  UUID,
} from "./http";

export function review(profile: unknown, baseline: ConvertProfile = sample) {
  return planProfileDiff(baseline, profile);
}

export function applyEndpoint() {
  return trustedEndpoint(process.env.CONVERT_CONFIG_APPLY_URL);
}

/** Whether any live configuration endpoint is configured (even if malformed, so callers fail closed). */
export function hasLiveConfigSource() {
  return (
    adminAuthMode() !== "off" ||
    Boolean(
      process.env.CONVERT_CONFIG_EXPORT_URL ||
      process.env.CONVERT_CONFIG_APPLY_URL ||
      process.env.CONVERT_API_URL,
    )
  );
}

/**
 * The tenant an upstream call names. A Console session or the gateway always names one (the verified binding or
 * `CONVERT_TENANT_ID`). A Shopify session names one only when the request narrowed to it, and otherwise leaves the
 * tenant to apps/api, which binds it to the verified shop. `null` means no usable tenant, so callers fail closed.
 */
function upstreamTenant(
  tenantId: string | undefined,
  shopify: boolean,
): { readonly tenantId: string | undefined } | null {
  const named = shopify ? tenantId : (tenantId ?? process.env.CONVERT_TENANT_ID);
  if (named === undefined && shopify) return { tenantId: undefined };
  return named && UUID.test(named) ? { tenantId: named.toLowerCase() } : null;
}

/** The tenant a verified principal pins upstream calls to: its Console binding, or a Shopify request's narrowing. */
export function principalTenant(granted: AdminPrincipal | null, request?: Request) {
  return isShopifyPrincipal(granted) ? requestedTenantId(request) : granted?.tenantId;
}

/** Appends `tenantId` and any other parameters to an upstream URL, leaving out an unnamed tenant. */
export function withTenantQuery(
  url: string,
  tenantId: string | undefined,
  extra: Record<string, string> = {},
): string {
  const query = new URLSearchParams({ ...(tenantId ? { tenantId } : {}), ...extra }).toString();
  return query ? `${url}?${query}` : url;
}

/** The configured apps/api tenant and write endpoint, or null so every write path fails closed. */
export function configApi(verifiedTenantId?: string, shopify = false) {
  const apply = applyEndpoint();
  const tenant = upstreamTenant(verifiedTenantId, shopify);
  if (!apply || !tenant) return null;
  const exportUrl = trustedEndpoint(
    process.env.CONVERT_CONFIG_EXPORT_URL || apply.replace(/\/apply$/, "/export"),
  );
  return { apply, export: exportUrl, tenantId: tenant.tenantId };
}

/** The configured read endpoint for GET /v1/config/export, derived from explicit export, apply, or API base URL. */
export function configExportApi(verifiedTenantId?: string, shopify = false) {
  const tenant = upstreamTenant(verifiedTenantId, shopify);
  if (!tenant) return null;
  const apply = applyEndpoint();
  const apiBase = trustedEndpoint(process.env.CONVERT_API_URL);
  const exportUrl = trustedEndpoint(
    process.env.CONVERT_CONFIG_EXPORT_URL ||
      apply?.replace(/\/apply$/, "/export") ||
      (apiBase ? apiBase.replace(/\/$/, "") + "/v1/config/export" : undefined),
  );
  if (!exportUrl) return null;
  return { export: exportUrl, tenantId: tenant.tenantId, applyEnabled: apply !== null };
}

/**
 * The tenant an upstream answer is about, when it is the one asked for: exactly the named tenant, or, when a Shopify
 * call left the tenant to apps/api, any UUID it bound the shop to. Anything else is `undefined`.
 */
export function answeredTenant(named: string | undefined, answered: unknown): string | undefined {
  if (typeof answered !== "string" || !UUID.test(answered)) return undefined;
  const tenantId = answered.toLowerCase();
  return named === undefined || named === tenantId ? tenantId : undefined;
}

type BaselineContent = {
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
};

export type ConfigBaseline =
  | (BaselineContent & {
      readonly source: "live";
      readonly applyEnabled: boolean;
      /** The verified tenant, so browser drafts never cross stores. */
      readonly tenantId?: string;
    })
  | (BaselineContent & {
      readonly source: "sample";
      readonly applyEnabled: false;
      readonly notice?: string;
    })
  | {
      /**
       * Access or the live profile is unavailable under Console OIDC, or the upstream API asked for
       * a store selection in any mode: no profile at all.
       */
      readonly source: "unavailable";
      readonly status: 401 | 403 | 502 | 503;
      readonly error: string;
      readonly notice: string;
      readonly applyEnabled: false;
    };

const preview = (notice?: string): ConfigBaseline => ({
  source: "sample",
  version: 1,
  digest: computeProfileDigest(sample),
  profile: sample,
  applyEnabled: false,
  ...(notice ? { notice } : {}),
});

const unavailable = (status: 401 | 403 | 502 | 503, error: string): ConfigBaseline => ({
  source: "unavailable",
  status,
  error,
  notice:
    error === "store_selection_required"
      ? "Select a store in Archway Console to load the live profile."
      : "The live profile is unavailable for this session.",
  applyEnabled: false,
});

/**
 * The tenant's current profile from GET /v1/config/export, or the sample in preview.
 * With Console OIDC enabled the bound tenant comes only from the verified token and the sample
 * is never returned; pass `request` to apply cross-origin and `?tenantId=` narrowing checks. The
 * gateway narrows against the configured tenant instead.
 */
export async function loadConfigBaseline(
  authorization: string | null,
  request?: Request,
  requestHeaders?: Headers,
): Promise<ConfigBaseline> {
  if (!request && adminAuthMode() !== "invalid") {
    if (requestHeaders) {
      const dual = rejectDualCredentials(requestHeaders);
      if (!dual.ok) return unavailable(dual.status, dual.error);
    } else if (authorization) {
      const dual = rejectDualCredentials(new Headers({ authorization }));
      if (!dual.ok) return unavailable(dual.status, dual.error);
    }
  }
  const oidc = await (request
    ? authorizeAdminRequest(request)
    : authorizeAdminAuthorization(authorization));
  if (oidc.kind === "denied") return unavailable(oidc.status, oidc.error);
  const granted = oidc.kind === "granted" ? oidc.principal : null;
  if (!granted && request && gatewayTenantMismatch(request))
    return unavailable(403, "tenant_mismatch");
  const api = configExportApi(principalTenant(granted, request), isShopifyPrincipal(granted));
  if (!api) {
    if (granted) return unavailable(503, "api_unconfigured");
    return hasLiveConfigSource() ? unavailable(502, "api_unavailable") : preview();
  }
  const token = granted
    ? granted.authorization
    : authorization && gatewayAuthorization(new Headers({ authorization }));
  if (!token) return unavailable(401, "unauthorized");
  try {
    const response = await fetch(withTenantQuery(api.export, api.tenantId), {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      ...(request ? { signal: request.signal } : {}),
      headers: { authorization: token, accept: "application/json" },
    });
    if (!response.ok) {
      if (response.status === 403) {
        if (await isUpstreamStoreSelectionRequired(response))
          return unavailable(403, "store_selection_required");
      } else {
        void response.body?.cancel().catch(() => {});
      }
      if (!granted && response.status === 403) return unavailable(403, "forbidden");
      if (!granted && response.status === 401) return unavailable(401, "unauthorized");
      return unavailable(502, "api_unavailable");
    }
    const parsedBody = await readJsonBodyWithLimit(response);
    if (!parsedBody.ok || !parsedBody.value || typeof parsedBody.value !== "object") {
      throw new Error();
    }
    const { version, digest, profile, ...rest } = parsedBody.value as Record<string, unknown>;
    const tenantId = answeredTenant(api.tenantId, rest["tenantId"]);
    if (tenantId === undefined) throw new Error();
    const parsed = parseConvertProfile(profile);
    if (
      typeof version === "number" &&
      Number.isSafeInteger(version) &&
      version >= 0 &&
      typeof digest === "string" &&
      DIGEST.test(digest) &&
      parsed.ok
    ) {
      return {
        source: "live",
        version,
        digest,
        profile: parsed.value,
        applyEnabled: api.applyEnabled,
        tenantId,
      };
    }
  } catch {
    return unavailable(502, "api_unavailable");
  }
  return unavailable(502, "api_unavailable");
}

export type WorkspaceProfileResult =
  | { readonly source: "preview"; readonly profile: ConvertProfile }
  | {
      readonly source: "live";
      readonly profile: ConvertProfile;
      readonly version: number;
      /** Tells whether a later live answer was about this same configuration. */
      readonly digest: string;
      /** The verified tenant, so checks run from this page stay pinned to its store. */
      readonly tenantId?: string;
    }
  | { readonly source: "error"; readonly status?: number; readonly error?: string };

/** Loads the live tenant profile for workspace views, failing closed when live config is configured but unavailable. */
export async function loadWorkspaceProfile(
  authorization: string | null,
  requestHeaders?: Headers,
): Promise<WorkspaceProfileResult> {
  if (adminAuthMode() !== "invalid") {
    if (requestHeaders) {
      const dual = rejectDualCredentials(requestHeaders);
      if (!dual.ok) return { source: "error", status: dual.status, error: dual.error };
    } else if (authorization) {
      const dual = rejectDualCredentials(new Headers({ authorization }));
      if (!dual.ok) return { source: "error", status: dual.status, error: dual.error };
    }
  }
  if (!hasLiveConfigSource()) return { source: "preview", profile: sample };
  const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
  if (baseline.source === "live") {
    const { profile, version, digest, tenantId } = baseline;
    return { source: "live", profile, version, digest, ...(tenantId ? { tenantId } : {}) };
  }
  if (baseline.source === "unavailable")
    return { source: "error", status: baseline.status, error: baseline.error };
  return { source: "error" };
}

export type ConfigAuditSummary =
  | {
      readonly kind: "config_apply";
      readonly added: number;
      readonly updated: number;
      readonly removed: number;
    }
  | {
      readonly kind: "promote_winner";
      readonly experimentKey: string;
      readonly winnerVariantKey: string;
      readonly force: boolean;
      readonly days: number;
    }
  | { readonly kind: "redacted" | "unknown" };

export interface ConfigAuditEntry {
  readonly auditId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly profileDigest: string;
  readonly actor: string;
  readonly appliedAt: string;
  readonly summary: ConfigAuditSummary;
}

export type ConfigAuditResult =
  | { readonly source: "preview" }
  | {
      readonly source: "live";
      readonly entries: readonly ConfigAuditEntry[];
      readonly timeZone?: string | undefined;
    }
  | { readonly source: "error"; readonly status: number; readonly error: string };

/** The read endpoint for GET /v1/config/audit, next to whichever export endpoint is configured. */
export function configAuditApi(verifiedTenantId?: string, shopify = false) {
  const api = configExportApi(verifiedTenantId, shopify);
  if (!api?.export.endsWith("/export")) return null;
  return { audit: api.export.replace(/\/export$/, "/audit"), tenantId: api.tenantId };
}

const AUDIT_LIMIT = /^(?:[1-9]|[1-4]\d|50)$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value !== "" && value.length <= max;
const isSlug = (value: unknown): value is string => typeof value === "string" && SLUG.test(value);
/** `Date.parse` rolls February 30 into March, so only a time that prints back unchanged is real. */
const isInstant = (value: unknown): value is string => {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
};

const failure = (status: number, error: string) => ({ status, body: { error } });

function readAuditSummary(raw: unknown): ConfigAuditSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const summary = raw as Record<string, unknown>;
  switch (summary["kind"]) {
    case "config_apply": {
      const { added, updated, removed } = summary;
      return isCount(added) && isCount(updated) && isCount(removed)
        ? { kind: "config_apply", added, updated, removed }
        : null;
    }
    case "promote_winner": {
      const { experimentKey, winnerVariantKey, force, days } = summary;
      return isSlug(experimentKey) &&
        isSlug(winnerVariantKey) &&
        typeof force === "boolean" &&
        isCount(days)
        ? { kind: "promote_winner", experimentKey, winnerVariantKey, force, days }
        : null;
    }
    case "redacted":
    case "unknown":
      return { kind: summary["kind"] };
    default:
      return null;
  }
}

function readAuditEntry(raw: unknown): ConfigAuditEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const { auditId, fromVersion, toVersion, profileDigest, actor, appliedAt, summary } =
    raw as Record<string, unknown>;
  const clean = readAuditSummary(summary);
  return clean &&
    typeof auditId === "string" &&
    UUID.test(auditId) &&
    isCount(fromVersion) &&
    isCount(toVersion) &&
    typeof profileDigest === "string" &&
    // Uninstalling a store replaces the digest with this word.
    (profileDigest === "redacted" || DIGEST.test(profileDigest)) &&
    isText(actor, 512) &&
    isInstant(appliedAt)
    ? { auditId, fromVersion, toVersion, profileDigest, actor, appliedAt, summary: clean }
    : null;
}

function validTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string") return false;
  try {
    Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * GET /v1/config/audit for the verified store, as an HTTP status and body. Pass `request` from a
 * route handler to apply the cross-origin and `?tenantId=` narrowing checks. Fields the page does
 * not use, and any answer about another store, are never passed on.
 */
export async function readConfigAudit(
  authorization: string | null,
  limit = "20",
  request?: Request,
): Promise<{ status: number; body: unknown }> {
  const oidc = await (request
    ? authorizeAdminRequest(request)
    : authorizeAdminAuthorization(authorization));
  if (oidc.kind === "denied") return failure(oidc.status, oidc.error);
  const granted = oidc.kind === "granted" ? oidc.principal : null;
  const token = granted
    ? granted.authorization
    : authorization && gatewayAuthorization(new Headers({ authorization }));
  if (!granted && request && token && gatewayTenantMismatch(request))
    return failure(403, "tenant_mismatch");
  const api = configAuditApi(principalTenant(granted, request), isShopifyPrincipal(granted));
  if (!api) return failure(503, "api_unconfigured");
  if (!token) return failure(401, "unauthorized");
  if (!granted && request && crossOrigin(request)) return failure(403, "cross_origin");
  if (!AUDIT_LIMIT.test(limit)) return failure(400, "invalid_request");
  const outage = failure(502, "api_unavailable");
  try {
    const response = await fetch(withTenantQuery(api.audit, api.tenantId, { limit }), {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      ...(request ? { signal: request.signal } : {}),
      headers: { authorization: token, accept: "application/json" },
    });
    if (!response.ok) {
      if (response.status === 403)
        return failure(
          403,
          (await isUpstreamStoreSelectionRequired(response))
            ? "store_selection_required"
            : "forbidden",
        );
      void response.body?.cancel().catch(() => {});
      if (response.status === 401) return failure(401, "unauthorized");
      return response.status === 422 ? failure(422, "unsafe_audit_output") : outage;
    }
    const invalid = failure(502, "invalid_audit");
    const parsed = await readJsonBodyWithLimit(response);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") return invalid;
    const { tenantId: answered, entries, timeZone } = parsed.value as Record<string, unknown>;
    const tenantId = answeredTenant(api.tenantId, answered);
    if (
      tenantId === undefined ||
      (api.tenantId !== undefined && answered !== api.tenantId) ||
      !Array.isArray(entries) ||
      entries.length > Number(limit)
    )
      return invalid;
    const clean = entries.map(readAuditEntry);
    return clean.includes(null)
      ? invalid
      : {
          status: 200,
          body: {
            tenantId,
            entries: clean,
            ...(validTimeZone(timeZone) ? { timeZone } : {}),
          },
        };
  } catch {
    return outage;
  }
}

/** The activity log for the configuration page. Only an unconfigured workspace is a preview. */
export async function loadConfigAudit(
  authorization: string | null,
  requestHeaders?: Headers,
  limit = 20,
): Promise<ConfigAuditResult> {
  if (adminAuthMode() !== "invalid") {
    const dual = rejectDualCredentials(
      requestHeaders ?? new Headers(authorization ? { authorization } : {}),
    );
    if (!dual.ok) return { source: "error", status: dual.status, error: dual.error };
  }
  if (!hasLiveConfigSource()) return { source: "preview" };
  const { status, body } = await readConfigAudit(authorization, String(limit));
  return status === 200
    ? {
        source: "live",
        entries: (body as { entries: ConfigAuditEntry[] }).entries,
        timeZone: (body as { timeZone?: string }).timeZone,
      }
    : { source: "error", status, error: (body as { error: string }).error };
}
