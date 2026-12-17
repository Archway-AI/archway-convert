import {
  computeProfileDigest,
  parseConvertProfile,
  planProfileDiff,
  type ConvertProfile,
} from "@archwayai/convert-config";
import { sample } from "./sample";
import { gatewayAuthorization, readJsonBodyWithLimit, trustedEndpoint, UUID } from "./http";

export function review(profile: unknown, baseline: ConvertProfile = sample) {
  return planProfileDiff(baseline, profile);
}

export const DIGEST = /^[a-f0-9]{64}$/;
export function applyEndpoint() {
  return trustedEndpoint(process.env.CONVERT_CONFIG_APPLY_URL);
}

/** Whether any live configuration endpoint is configured (even if malformed, so callers fail closed). */
export function hasLiveConfigSource() {
  return Boolean(
    process.env.CONVERT_CONFIG_EXPORT_URL ||
    process.env.CONVERT_CONFIG_APPLY_URL ||
    process.env.CONVERT_API_URL,
  );
}

/** The configured apps/api tenant and write endpoint, or null so every write path fails closed. */
export function configApi() {
  const apply = applyEndpoint();
  const tenantId = process.env.CONVERT_TENANT_ID;
  if (!apply || !tenantId || !UUID.test(tenantId)) return null;
  const exportUrl = trustedEndpoint(
    process.env.CONVERT_CONFIG_EXPORT_URL || apply.replace(/\/apply$/, "/export"),
  );
  return { apply, export: exportUrl, tenantId: tenantId.toLowerCase() };
}

/** The configured read endpoint for GET /v1/config/export, derived from explicit export, apply, or API base URL. */
export function configExportApi() {
  const tenantId = process.env.CONVERT_TENANT_ID;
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

export type ConfigBaseline = {
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
} & (
  | { readonly source: "live"; readonly applyEnabled: boolean }
  | { readonly source: "sample"; readonly applyEnabled: false; readonly notice?: string }
);

const preview = (notice?: string): ConfigBaseline => ({
  source: "sample",
  version: 1,
  digest: computeProfileDigest(sample),
  profile: sample,
  applyEnabled: false,
  ...(notice ? { notice } : {}),
});

/** The tenant's current profile from GET /v1/config/export, or the sample in preview. */
export async function loadConfigBaseline(authorization: string | null): Promise<ConfigBaseline> {
  const api = configExportApi();
  if (!api) return preview();
  const token = authorization && gatewayAuthorization(new Headers({ authorization }));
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
      void response.body?.cancel().catch(() => {});
      throw new Error();
    }
    const parsedBody = await readJsonBodyWithLimit(response);
    if (!parsedBody.ok || !parsedBody.value || typeof parsedBody.value !== "object") {
      throw new Error();
    }
    const { tenantId, version, digest, profile } = parsedBody.value as Record<string, unknown>;
    if (typeof tenantId === "string" && tenantId.toLowerCase() !== api.tenantId) {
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
      };
    }
  } catch {
    // Fall through to the read-only preview.
  }
  return preview("The live profile is unavailable. Showing the sample profile.");
}

export type WorkspaceProfileResult =
  | { readonly source: "preview"; readonly profile: ConvertProfile }
  | { readonly source: "live"; readonly profile: ConvertProfile; readonly version: number }
  | { readonly source: "error" };

/** Loads the live tenant profile for workspace views, failing closed when live config is configured but unavailable. */
export async function loadWorkspaceProfile(
  authorization: string | null,
): Promise<WorkspaceProfileResult> {
  if (!hasLiveConfigSource()) return { source: "preview", profile: sample };
  const baseline = await loadConfigBaseline(authorization);
  if (baseline.source === "live") {
    return { source: "live", profile: baseline.profile, version: baseline.version };
  }
  return { source: "error" };
}
