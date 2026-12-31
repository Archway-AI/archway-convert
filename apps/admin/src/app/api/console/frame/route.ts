import { fetchConsoleFrame } from "@archwayai/console-kit/frame-client";
import {
  authorizeAdminRequest,
  isShopifyPrincipal,
  validateConsoleOidcConfig,
} from "../../../../auth";
import { ADMIN_RESPONSE_HEADERS } from "../../../../http";

export const dynamic = "force-dynamic";

/**
 * What Console knows for the shared menu, asked with the signed-in person's verified token. The
 * token goes only to the configured issuer. `frame` is null when Console gives no usable answer.
 */
export async function GET(request: Request): Promise<Response> {
  const answer = (body: object, status = 200) =>
    Response.json(body, { status, headers: ADMIN_RESPONSE_HEADERS });
  const auth = await authorizeAdminRequest(request);
  if (auth.kind === "denied") return answer({ error: auth.error }, auth.status);
  const settings = validateConsoleOidcConfig();
  if (auth.kind === "disabled" || isShopifyPrincipal(auth.principal) || !settings.ok)
    return answer({ frame: null, consoleUrl: null });
  const consoleUrl = settings.config.issuer;
  const frame = await fetchConsoleFrame({
    consoleUrl,
    accessToken: auth.principal.authorization.slice("Bearer ".length),
    allowLoopbackHttp: settings.config.allowLoopbackHttp === true,
  });
  const response = answer({ frame, consoleUrl: frame ? consoleUrl : null });
  const storeId = auth.principal.storeId;
  if (frame?.stores.some((store) => store.id === storeId))
    response.headers.set("X-Convert-Store-Id", storeId);
  return response;
}
