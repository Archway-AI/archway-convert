import { serializeCanonicalProfile } from "@archwayai/convert-config";
import { adminAuthMode } from "../../../../auth";
import {
  ADMIN_RESPONSE_HEADERS,
  crossOrigin,
  gatewayAuthorization,
  rejectDualCredentials,
} from "../../../../http";
import { configExportApi, hasLiveConfigSource, loadConfigBaseline } from "../../../../plan";

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: ADMIN_RESPONSE_HEADERS });

/** The caller's current profile, version and digest, so an open draft can rebase after a conflict. */
export async function GET(request: Request) {
  const authorization = gatewayAuthorization(request.headers);
  // With Console OIDC on, `loadConfigBaseline` runs these checks through `authorizeAdminRequest`.
  if (adminAuthMode() === "off") {
    const dual = rejectDualCredentials(request.headers);
    if (!dual.ok) return json({ error: dual.error }, dual.status);
    if (configExportApi() && !authorization) return json({ error: "unauthorized" }, 401);
    if (crossOrigin(request)) return json({ error: "cross_origin" }, 403);
  }
  const baseline = await loadConfigBaseline(authorization, request);
  if (baseline.source === "unavailable") return json({ error: baseline.error }, baseline.status);
  // A configured store must never be answered with the sample profile.
  if (hasLiveConfigSource() && baseline.source !== "live")
    return json({ error: "api_unavailable" }, 502);
  const { source, version, digest, profile, applyEnabled } = baseline;
  return json({
    source,
    version,
    digest,
    profile,
    // The exact Source JSON server rendering shows, so a client-loaded editor matches it byte for byte.
    canonicalProfile: serializeCanonicalProfile(profile),
    applyEnabled,
    shopDomain: profile.host.shopDomain ?? null,
    ...(baseline.source === "live" && baseline.tenantId ? { tenantId: baseline.tenantId } : {}),
  });
}
