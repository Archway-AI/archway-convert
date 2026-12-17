import { resolveAdminSession } from "../../../../auth";
import { crossOrigin, readJsonBodyWithLimit, trustedEndpoint } from "../../../../http";

const NO_STORE = { "cache-control": "private, no-store" } as const;
const MAX_PROMOTE_BODY_BYTES = 4096;
const fail = (status: number, error: string) =>
  Response.json({ error }, { status, headers: NO_STORE });
const slug = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value);

export async function POST(request: Request) {
  const base = trustedEndpoint(process.env.CONVERT_API_URL);
  if (!base) return fail(503, "api_unconfigured");
  const session = resolveAdminSession(request.headers);
  if (!session.ok && session.status !== 403) return fail(session.status, session.error);
  if (crossOrigin(request)) return fail(403, "cross_origin");
  if (!session.ok) return fail(session.status, session.error);
  const { authorization, tenantId } = session.context;
  const body = await readJsonBodyWithLimit(request, MAX_PROMOTE_BODY_BYTES);
  if (!body.ok) return body.response;
  const draft = body.value;
  // The dashboard cannot override the tenant or force a decision.
  if (
    !draft ||
    typeof draft !== "object" ||
    Array.isArray(draft) ||
    Object.keys(draft).length !== 2 ||
    !Object.hasOwn(draft, "experimentKey") ||
    !Object.hasOwn(draft, "winnerVariantKey")
  )
    return fail(400, "invalid_request");
  const rec = draft as Record<string, unknown>;
  if (!slug(rec.experimentKey) || !slug(rec.winnerVariantKey)) return fail(400, "invalid_request");
  const { experimentKey, winnerVariantKey } = rec;
  try {
    const response = await fetch(base.replace(/\/$/, "") + "/v1/experiments/promote-winner", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ tenantId, experimentKey, winnerVariantKey }),
    });
    if (!response.ok) {
      await response.body?.cancel();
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
