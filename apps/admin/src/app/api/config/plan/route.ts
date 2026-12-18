import { consoleOidcMode } from "../../../../auth";
import { crossOrigin, gatewayAuthorization, readJsonBodyWithLimit } from "../../../../http";
import { configExportApi, loadConfigBaseline, review } from "../../../../plan";

const NO_STORE = { "cache-control": "private, no-store" } as const;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export async function POST(request: Request) {
  const authorization = gatewayAuthorization(request.headers);
  let baseline: Awaited<ReturnType<typeof loadConfigBaseline>> | undefined;
  if (consoleOidcMode() !== "off") {
    if (crossOrigin(request)) return json({ error: "cross_origin" }, 403);
    baseline = await loadConfigBaseline(authorization, request);
    if (baseline.source === "unavailable") return json({ error: baseline.error }, baseline.status);
  }
  const body = await readJsonBodyWithLimit(request, undefined, NO_STORE);
  if (!body.ok) return body.response;
  baseline ??= await loadConfigBaseline(authorization, request);
  if (baseline.source === "unavailable") return json({ error: baseline.error }, baseline.status);
  if (configExportApi() && authorization && baseline.source !== "live") {
    return json({ error: "Configuration API is unavailable." }, 502);
  }
  const plan = review(body.value, baseline.profile);
  if (plan.valid) return json(plan);
  const [issue] = plan.validationErrors;
  const path = issue?.match(
    /^(?:host|schemaVersion|blocks|rulesets|surveys|promoPlacements|experiments|landingPages)(?:\.\d+)?\b/,
  )?.[0];
  return json(
    {
      error: path
        ? `Check the configuration at ${path}.`
        : "Check the profile structure and remove any private data.",
    },
    422,
  );
}
