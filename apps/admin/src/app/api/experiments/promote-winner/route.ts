import { authorizeAdminRequest, isShopifyPrincipal } from "../../../../auth";
import { principalTenant } from "../../../../plan";
import {
  ADMIN_RESPONSE_HEADERS,
  crossOrigin,
  DIGEST,
  gatewayAuthorization,
  isUpstreamStoreSelectionRequired,
  readJsonBodyWithLimit,
  readJsonRequest,
  trustedEndpoint,
  UUID,
} from "../../../../http";

const NO_STORE = ADMIN_RESPONSE_HEADERS;
const MAX_PROMOTE_BODY_BYTES = 4096;
const allowed = new Set([
  "experimentKey",
  "winnerVariantKey",
  "expectedTenantId",
  "expectedVersion",
  "expectedDigest",
]);
const fail = (status: number, error: string) =>
  Response.json({ error }, { status, headers: NO_STORE });
const slug = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value);

export async function POST(request: Request) {
  const oidc = await authorizeAdminRequest(request);
  if (oidc.kind === "denied") return fail(oidc.status, oidc.error);
  const granted = oidc.kind === "granted" ? oidc.principal : null;
  const base = trustedEndpoint(process.env.CONVERT_API_URL);
  const shopify = isShopifyPrincipal(granted);
  const pinned = granted
    ? principalTenant(granted, request)
    : process.env.CONVERT_TENANT_ID?.toLowerCase();
  if (!base || (!shopify && (!pinned || !UUID.test(pinned)))) return fail(503, "api_unconfigured");
  const authorization = granted ? granted.authorization : gatewayAuthorization(request.headers);
  if (!authorization) return fail(401, "unauthorized");
  if (!granted && crossOrigin(request)) return fail(403, "cross_origin");
  const body = await readJsonRequest(request, MAX_PROMOTE_BODY_BYTES, NO_STORE);
  if (!body.ok) return body.response;
  const draft = body.value;
  // The dashboard cannot override the tenant or force a decision. It can only state what it reviewed.
  if (
    !draft ||
    typeof draft !== "object" ||
    Array.isArray(draft) ||
    Object.keys(draft).some((key) => !allowed.has(key))
  )
    return fail(400, "invalid_request");
  const rec = draft as Record<string, unknown>;
  if (!slug(rec.experimentKey) || !slug(rec.winnerVariantKey)) return fail(400, "invalid_request");
  const { experimentKey, winnerVariantKey, expectedTenantId, expectedVersion, expectedDigest } =
    rec;
  if (
    (expectedTenantId !== undefined &&
      (typeof expectedTenantId !== "string" || !UUID.test(expectedTenantId))) ||
    (expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || (expectedVersion as number) < 0)) ||
    (expectedDigest !== undefined &&
      (typeof expectedDigest !== "string" || !DIGEST.test(expectedDigest)))
  )
    return fail(400, "invalid_request");
  const expected = expectedTenantId?.toLowerCase();
  if (expected !== undefined && pinned !== undefined && expected !== pinned)
    return fail(409, "tenant_mismatch");
  // A Shopify session without a narrowed tenant forwards what it reviewed and lets apps/api match it to the shop.
  const tenantId = pinned ?? expected;
  try {
    const response = await fetch(base.replace(/\/$/, "") + "/v1/experiments/promote-winner", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { authorization, "content-type": "application/json" },
      // JSON.stringify drops preconditions the dashboard did not send.
      body: JSON.stringify({
        tenantId,
        experimentKey,
        winnerVariantKey,
        expectedVersion,
        expectedDigest,
      }),
    });
    if (!response.ok) {
      if (response.status === 403) {
        if (await isUpstreamStoreSelectionRequired(response))
          return fail(403, "store_selection_required");
      } else {
        void response.body?.cancel().catch(() => {});
      }
      return fail(
        [400, 401, 403, 404, 409, 413].includes(response.status) ? response.status : 502,
        "promotion_failed",
      );
    }
    const result = await readJsonBodyWithLimit(response);
    const data = result.ok && result.value;
    if (
      !data ||
      typeof data !== "object" ||
      !("status" in data) ||
      data.status !== "concluded" ||
      !("experimentKey" in data) ||
      data.experimentKey !== experimentKey ||
      !("winnerVariantKey" in data) ||
      data.winnerVariantKey !== winnerVariantKey
    )
      return fail(502, "invalid_response");
    return Response.json(
      { experimentKey, winnerVariantKey, status: "concluded" },
      { headers: NO_STORE },
    );
  } catch {
    return fail(502, "api_unavailable");
  }
}
