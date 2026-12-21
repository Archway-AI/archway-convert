import { authorizeAdminRequest, gatewayTenantMismatch, isShopifyPrincipal } from "../../../../auth";
import { canonicalizeProfile, parseConvertProfile } from "@archwayai/convert-config";
import {
  ADMIN_RESPONSE_HEADERS,
  crossOrigin,
  DIGEST,
  gatewayAuthorization,
  isUpstreamStoreSelectionRequired,
  readJsonBodyWithLimit,
  readJsonRequest,
} from "../../../../http";
import { configApi, principalTenant } from "../../../../plan";

const NO_STORE = ADMIN_RESPONSE_HEADERS;
const MAX_UPSTREAM_BYTES = 1_048_576;
const fail = (status: number, error: string) =>
  Response.json({ error }, { status, headers: NO_STORE });

/** Reads the upstream JSON with a hard 1 MiB ceiling; `undefined` means oversized or not JSON. */
async function readUpstreamJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length") ?? 0) > MAX_UPSTREAM_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const body = await readJsonBodyWithLimit(response, MAX_UPSTREAM_BYTES);
  return body.ok ? body.value : undefined;
}

const upstreamErrors: Record<number, string> = {
  400: "Profile failed server validation.",
  401: "Sign in to apply changes.",
  403: "You do not have permission to modify this tenant.",
  404: "Tenant not found.",
  409: "Configuration changed since this draft was loaded. Refresh and review again.",
  413: "Request body exceeds 1 MiB limit.",
};
const deniedMessages = {
  401: "Sign in to apply changes.",
  403: "You do not have permission to modify this tenant.",
  503: "Apply is unavailable.",
} as const;
/** Denials the editor turns into a specific next step. */
const passthrough = new Set([
  "store_selection_required",
  "dual_credentials_rejected",
  "tenant_mismatch",
]);
const unavailable = () => fail(502, "Configuration API is unavailable.");
const allowed = new Set(["profile", "expectedVersion", "expectedDigest", "dryRun"]);

function parseDraft(body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const draft = body as Record<string, unknown>;
  const { profile, expectedVersion, expectedDigest, dryRun } = draft;
  if (
    Object.keys(draft).some((key) => !allowed.has(key)) ||
    !Number.isSafeInteger(expectedVersion) ||
    (expectedVersion as number) < 0 ||
    typeof expectedDigest !== "string" ||
    !DIGEST.test(expectedDigest) ||
    (dryRun !== undefined && typeof dryRun !== "boolean")
  )
    return null;
  const parsed = parseConvertProfile(profile);
  if (!parsed.ok) return null;
  return {
    profile: canonicalizeProfile(parsed.value),
    expectedVersion: expectedVersion as number,
    expectedDigest,
    ...(dryRun !== undefined ? { dryRun } : {}),
  };
}

function parseResult(data: unknown) {
  const { applied, noOp, dryRun, version, digest, plan } = (data ?? {}) as Record<string, unknown>;
  if (
    typeof applied !== "boolean" ||
    typeof noOp !== "boolean" ||
    typeof dryRun !== "boolean" ||
    !Number.isSafeInteger(version) ||
    (version as number) < 0 ||
    typeof digest !== "string" ||
    !DIGEST.test(digest)
  )
    return null;
  const { hasChanges, summary } = (plan ?? {}) as Record<string, unknown>;
  return {
    applied,
    noOp,
    dryRun,
    version,
    digest,
    ...(typeof hasChanges === "boolean" ? { plan: { hasChanges, summary } } : {}),
  };
}

export async function POST(request: Request) {
  const oidc = await authorizeAdminRequest(request);
  if (oidc.kind === "denied") {
    if (passthrough.has(oidc.error)) return fail(oidc.status, oidc.error);
    return fail(oidc.status, deniedMessages[oidc.status]);
  }
  const granted = oidc.kind === "granted" ? oidc.principal : null;
  const authorization = granted ? granted.authorization : gatewayAuthorization(request.headers);
  if (!granted && authorization && gatewayTenantMismatch(request))
    return fail(403, "tenant_mismatch");
  const api = configApi(principalTenant(granted, request), isShopifyPrincipal(granted));
  if (!api) return fail(503, "Apply is unavailable.");
  if (!authorization) return fail(401, "Sign in to apply changes.");
  if (!granted && crossOrigin(request)) return fail(403, "Cross-origin request rejected.");
  const body = await readJsonRequest(request, undefined, NO_STORE);
  if (!body.ok) return body.response;
  const draft = parseDraft(body.value);
  if (!draft) return fail(400, "Supply a valid profile, expected version and SHA-256 digest.");

  try {
    const response = await fetch(api.apply, {
      method: "PUT",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ tenantId: api.tenantId, ...draft }),
    });
    if (!response.ok) {
      if (response.status === 403) {
        if (await isUpstreamStoreSelectionRequired(response))
          return fail(403, "store_selection_required");
      } else {
        void response.body?.cancel().catch(() => {});
      }
      const error = upstreamErrors[response.status];
      return error ? fail(response.status, error) : unavailable();
    }
    const result = parseResult(await readUpstreamJson(response));
    return result ? Response.json(result, { headers: NO_STORE }) : unavailable();
  } catch {
    return unavailable();
  }
}
