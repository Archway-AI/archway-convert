import { gatewayAuthorization, readJsonBodyWithLimit } from "../../../../http";
import { configExportApi, loadConfigBaseline, review } from "../../../../plan";

export async function POST(request: Request) {
  const body = await readJsonBodyWithLimit(request);
  if (!body.ok) return body.response;
  const authorization = gatewayAuthorization(request.headers);
  const baseline = await loadConfigBaseline(authorization);
  if (configExportApi() && authorization && baseline.source !== "live") {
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
