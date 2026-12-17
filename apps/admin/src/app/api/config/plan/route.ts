import { resolveAdminSession } from "../../../../auth";
import { gatewayAuthorization, readJsonBodyWithLimit } from "../../../../http";
import { configExportConfigured, loadConfigBaseline, review } from "../../../../plan";

const sessionErrors = {
  401: "Sign in to review changes.",
  403: "You do not have permission to view this tenant.",
  503: "Configuration API is unavailable.",
} as const;

export async function POST(request: Request) {
  const body = await readJsonBodyWithLimit(request);
  if (!body.ok) return body.response;
  // Unconfigured preview, or a signed-out visitor, plans against the sample profile.
  let baseline = await loadConfigBaseline(null);
  if (configExportConfigured() && gatewayAuthorization(request.headers)) {
    const session = resolveAdminSession(request.headers);
    if (!session.ok)
      return Response.json({ error: sessionErrors[session.status] }, { status: session.status });
    baseline = await loadConfigBaseline(request.headers);
    if (baseline.source !== "live")
      return Response.json({ error: "Configuration API is unavailable." }, { status: 502 });
  }
  const plan = review(body.value, baseline.profile);
  if (plan.valid) return Response.json(plan);
  const [issue] = plan.validationErrors;
  const path = issue?.match(
    /^(?:host|schemaVersion|blocks|rulesets|surveys|promoPlacements|experiments|landingPages)(?:\.\d+)?\b/,
  )?.[0];
  return Response.json(
    {
      error: path
        ? `Check the configuration at ${path}.`
        : "Check the profile structure and remove any private data.",
    },
    { status: 422 },
  );
}
