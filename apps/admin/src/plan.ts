import {
  computeProfileDigest,
  parseConvertProfile,
  planProfileDiff,
  type ConvertProfile,
} from "@archwayai/convert-config";
import {
  authorizeAdminAuthorization,
  authorizeAdminRequest,
  consoleOidcMode,
  gatewayTenantMismatch,
} from "./auth";
import { sample } from "./sample";
import {
  DIGEST,
  gatewayAuthorization,
  isUpstreamStoreSelectionRequired,
  readJsonBodyWithLimit,
  rejectDualCredentials,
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
    consoleOidcMode() !== "off" ||
    Boolean(
      process.env.CONVERT_CONFIG_EXPORT_URL ||
      process.env.CONVERT_CONFIG_APPLY_URL ||
      process.env.CONVERT_API_URL,
    )
  );
}

/** The configured apps/api tenant and write endpoint, or null so every write path fails closed. */
export function configApi(verifiedTenantId?: string) {
  const apply = applyEndpoint();
  const tenantId = verifiedTenantId ?? process.env.CONVERT_TENANT_ID;
  if (!apply || !tenantId || !UUID.test(tenantId)) return null;
  const exportUrl = trustedEndpoint(
    process.env.CONVERT_CONFIG_EXPORT_URL || apply.replace(/\/apply$/, "/export"),
  );
  return { apply, export: exportUrl, tenantId: tenantId.toLowerCase() };
}

/** The configured read endpoint for GET /v1/config/export, derived from explicit export, apply, or API base URL. */
export function configExportApi(verifiedTenantId?: string) {
  const tenantId = verifiedTenantId ?? process.env.CONVERT_TENANT_ID;
  if (!tenantId || !UUID.test(tenantId)) return null;
  const apply = applyEndpoint();
  const apiBase = trustedEndpoint(process.env.CONVERT_API_URL);
  const exportUrl = trustedEndpoint(
    process.env.CONVERT_CONFIG_EXPORT_URL ||
      apply?.replace(/\/apply$/, "/export") ||
      (apiBase ? apiBase.replace(/\/$/, "") + "/v1/config/export" : undefined),
  );
  if (!exportUrl) return null;
  return { export: exportUrl, tenantId: tenantId.toLowerCase(), applyEnabled: apply !== null };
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
  if (!request && consoleOidcMode() !== "invalid") {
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
  const api = configExportApi(granted?.tenantId);
  if (!api) return granted ? unavailable(503, "api_unconfigured") : preview();
  const token = granted
    ? granted.authorization
    : authorization && gatewayAuthorization(new Headers({ authorization }));
  if (!token)
    return preview("Sign in through the Archway Console gateway to load the live profile.");
  try {
    const response = await fetch(`${api.export}?tenantId=${api.tenantId}`, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization: token, accept: "application/json" },
    });
    if (!response.ok) {
      if (response.status === 403) {
        if (await isUpstreamStoreSelectionRequired(response))
          return unavailable(403, "store_selection_required");
      } else {
        void response.body?.cancel().catch(() => {});
      }
      throw new Error();
    }
    const parsedBody = await readJsonBodyWithLimit(response);
    if (!parsedBody.ok || !parsedBody.value || typeof parsedBody.value !== "object") {
      throw new Error();
    }
    const { tenantId, version, digest, profile } = parsedBody.value as Record<string, unknown>;
    if (typeof tenantId !== "string" || tenantId.toLowerCase() !== api.tenantId) {
      throw new Error();
    }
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
        tenantId: api.tenantId,
      };
    }
  } catch {
    // Fall through to the read-only preview.
  }
  if (granted) return unavailable(502, "api_unavailable");
  return preview("The live profile is unavailable. Showing the sample profile.");
}

export type WorkspaceProfileResult =
  | { readonly source: "preview"; readonly profile: ConvertProfile }
  | { readonly source: "live"; readonly profile: ConvertProfile; readonly version: number }
  | { readonly source: "error"; readonly status?: number; readonly error?: string };

/** Loads the live tenant profile for workspace views, failing closed when live config is configured but unavailable. */
export async function loadWorkspaceProfile(
  authorization: string | null,
  requestHeaders?: Headers,
): Promise<WorkspaceProfileResult> {
  if (consoleOidcMode() !== "invalid") {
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
    return { source: "live", profile: baseline.profile, version: baseline.version };
  }
  if (baseline.source === "unavailable")
    return { source: "error", status: baseline.status, error: baseline.error };
  return { source: "error" };
}
