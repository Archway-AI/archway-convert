import { canonicalizeProfile, parseConvertProfile } from "@archwayai/convert-config";
import { resolveAdminSession } from "../../../../auth";
import { crossOrigin, readJsonBodyWithLimit } from "../../../../http";
import { configApi, configApplyConfigured, DIGEST } from "../../../../plan";

const fail = (status: number, error: string) => Response.json({ error }, { status });

const upstreamErrors: Record<number, string> = {
  400: "Profile failed server validation.",
  401: "Sign in to apply changes.",
  403: "You do not have permission to modify this tenant.",
  404: "Tenant not found.",
  409: "Configuration changed since this draft was loaded. Refresh and review again.",
  413: "Request body exceeds 1 MiB limit.",
};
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

const sessionErrors = {
  401: "Sign in to apply changes.",
  403: "You do not have permission to modify this tenant.",
  503: "Apply is unavailable.",
} as const;

export async function POST(request: Request) {
  if (!configApplyConfigured()) return fail(503, sessionErrors[503]);
  const session = resolveAdminSession(request.headers);
  if (!session.ok && session.status !== 403)
    return fail(session.status, sessionErrors[session.status]);
  if (crossOrigin(request)) return fail(403, "Cross-origin request rejected.");
  if (!session.ok) return fail(session.status, sessionErrors[session.status]);
  const { authorization, tenantId } = session.context;
  const api = configApi(tenantId);
  if (!api) return fail(503, sessionErrors[503]);
  const body = await readJsonBodyWithLimit(request);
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
      const error = upstreamErrors[response.status];
      return error ? fail(response.status, error) : unavailable();
    }
    const result = parseResult(await response.json());
    return result ? Response.json(result) : unavailable();
  } catch {
    return unavailable();
  }
}
