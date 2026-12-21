import { ADMIN_RESPONSE_HEADERS, gatewayAuthorization } from "../../../../http";
import { readConfigAudit } from "../../../../plan";

/** The verified store's most recent publishes and winner promotions, newest first. */
export async function GET(request: Request) {
  const limit = new URL(request.url).searchParams.get("limit") ?? undefined;
  const { status, body } = await readConfigAudit(
    gatewayAuthorization(request.headers),
    limit,
    request,
  );
  return Response.json(body, { status, headers: ADMIN_RESPONSE_HEADERS });
}
