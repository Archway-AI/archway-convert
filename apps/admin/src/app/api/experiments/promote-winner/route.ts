import {
  crossOrigin,
  gatewayAuthorization,
  readJsonBodyWithLimit,
  trustedEndpoint,
  UUID,
} from "../../../../http";

const fail = (status: number, error: string) => Response.json({ error }, { status });
const slug = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value);

export async function POST(request: Request) {
  const base = trustedEndpoint(process.env.CONVERT_API_URL);
  const tenantId = process.env.CONVERT_TENANT_ID?.toLowerCase();
  if (!base || !tenantId || !UUID.test(tenantId)) return fail(503, "api_unconfigured");
  const authorization = gatewayAuthorization(request.headers);
  if (!authorization) return fail(401, "unauthorized");
  if (crossOrigin(request)) return fail(403, "cross_origin");
  const body = await readJsonBodyWithLimit(request);
  if (!body.ok) return body.response;
  const draft = body.value;
  // The dashboard cannot override the tenant or force a decision.
  if (
    !draft ||
    typeof draft !== "object" ||
    Object.keys(draft).length !== 2 ||
    !("experimentKey" in draft) ||
    !("winnerVariantKey" in draft) ||
    !slug(draft.experimentKey) ||
    !slug(draft.winnerVariantKey)
  )
    return fail(400, "invalid_request");
  const { experimentKey, winnerVariantKey } = draft;
  try {
    const response = await fetch(base.replace(/\/$/, "") + "/v1/experiments/promote-winner", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ tenantId, experimentKey, winnerVariantKey }),
    });
    if (!response.ok)
      return fail(
        [400, 401, 403, 404, 409, 413].includes(response.status) ? response.status : 502,
        "promotion_failed",
      );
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
    return Response.json({ experimentKey, winnerVariantKey, status: "concluded" });
  } catch {
    return fail(502, "api_unavailable");
  }
}
