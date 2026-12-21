import { authorizeAdminRequest, gatewayTenantMismatch } from "../../../../auth";
import {
  ADMIN_RESPONSE_HEADERS,
  crossOrigin,
  gatewayAuthorization,
  isUpstreamStoreSelectionRequired,
  readJsonBodyWithLimit,
  readJsonRequest,
  trustedEndpoint,
  UUID,
} from "../../../../http";
import { parseTraceRequest, sanitizeOfferTrace } from "../../../../offer-trace";

const MAX_TRACE_BODY_BYTES = 16_384;
const fail = (status: number, error: string) =>
  Response.json({ error }, { status, headers: ADMIN_RESPONSE_HEADERS });

const upstreamErrors: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "ruleset_not_found",
  422: "unsafe_trace_output",
  429: "rate_limited",
};

/** Checks one cart against the store's live rules. Read-only: the Convert API records nothing. */
export async function POST(request: Request) {
  const oidc = await authorizeAdminRequest(request);
  if (oidc.kind === "denied") return fail(oidc.status, oidc.error);
  const granted = oidc.kind === "granted" ? oidc.principal : null;
  const authorization = granted ? granted.authorization : gatewayAuthorization(request.headers);
  if (!granted && authorization && gatewayTenantMismatch(request))
    return fail(403, "tenant_mismatch");
  const base = trustedEndpoint(process.env.CONVERT_API_URL);
  const tenantId = granted ? granted.tenantId : process.env.CONVERT_TENANT_ID?.toLowerCase();
  if (!base || !tenantId || !UUID.test(tenantId)) return fail(503, "api_unconfigured");
  if (!authorization) return fail(401, "unauthorized");
  if (!granted && crossOrigin(request)) return fail(403, "cross_origin");
  const body = await readJsonRequest(request, MAX_TRACE_BODY_BYTES, ADMIN_RESPONSE_HEADERS);
  if (!body.ok) return body.response;
  const trace = parseTraceRequest(body.value);
  if (!trace) return fail(400, "invalid_request");
  try {
    const response = await fetch(base.replace(/\/$/, "") + "/v1/debug/trace-offer", {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { authorization, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...trace, tenantId }),
    });
    if (!response.ok) {
      if (response.status === 403) {
        if (await isUpstreamStoreSelectionRequired(response))
          return fail(403, "store_selection_required");
      } else {
        void response.body?.cancel().catch(() => {});
      }
      const error = upstreamErrors[response.status];
      return error ? fail(response.status, error) : fail(502, "api_unavailable");
    }
    const parsed = await readJsonBodyWithLimit(response);
    const clean =
      parsed.ok &&
      sanitizeOfferTrace(parsed.value, {
        tenantId,
        rulesetId: trace.rulesetId,
        blockKey: trace["blockKey"],
      });
    if (!clean) return fail(502, "api_unavailable");
    return clean.kind === "inactive"
      ? fail(409, "tenant_inactive")
      : Response.json(clean.data, { headers: ADMIN_RESPONSE_HEADERS });
  } catch {
    return fail(502, "api_unavailable");
  }
}
