import { adminAuthMode } from "../../../../auth";
import {
  ADMIN_RESPONSE_HEADERS,
  crossOrigin,
  gatewayAuthorization,
  readJsonRequest,
  rejectDualCredentials,
} from "../../../../http";
import { configExportApi, loadConfigBaseline, review } from "../../../../plan";

const NO_STORE = ADMIN_RESPONSE_HEADERS;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export async function POST(request: Request) {
  const mode = adminAuthMode();
  const authorization = gatewayAuthorization(request.headers);
  let baseline: Awaited<ReturnType<typeof loadConfigBaseline>> | undefined;
  if (mode !== "off") {
    baseline = await loadConfigBaseline(authorization, request);
    if (baseline.source === "unavailable") return json({ error: baseline.error }, baseline.status);
  } else {
    const dual = rejectDualCredentials(request.headers);
    if (!dual.ok) return json({ error: dual.error }, dual.status);
    if (configExportApi() && !authorization)
      return json({ error: "Sign in to review changes." }, 401);
    if (crossOrigin(request)) return json({ error: "Cross-origin request rejected." }, 403);
  }
  const body = await readJsonRequest(request, undefined, NO_STORE);
  if (!body.ok) return body.response;
  baseline ??= await loadConfigBaseline(authorization, request);
  if (baseline.source === "unavailable") return json({ error: baseline.error }, baseline.status);
  if (configExportApi() && baseline.source !== "live") {
    return json({ error: "Configuration API is unavailable." }, 502);
  }
  const plan = review(body.value, baseline.profile);
  if (plan.valid) return json(plan);
  const [issue] = plan.validationErrors;
  const path = issue?.match(
    /^(?:host|schemaVersion|blocks|rulesets|surveys|promoPlacements|experiments|landingPages)(?:\.\d+)?\b/,
  )?.[0];
  if (path === "schemaVersion") {
    const profile = body.value;
    const missing = profile && typeof profile === "object" && !("schemaVersion" in profile);
    return json(
      {
        error: missing
          ? "The settings file is missing its format version."
          : "This settings file uses an unsupported format version.",
      },
      422,
    );
  }
  return json(
    {
      error: path
        ? `Check the configuration at ${path}.`
        : "Check the profile structure and remove any private data.",
    },
    422,
  );
}
