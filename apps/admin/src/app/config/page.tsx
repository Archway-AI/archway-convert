import { headers } from "next/headers";
import { gatewayAuthorization } from "../../http";
import { loadConfigBaseline } from "../../plan";
import { ConfigView } from "./view";

export const dynamic = "force-dynamic";

export default async function Page() {
  const requestHeaders = await headers();
  const baseline = await loadConfigBaseline(
    gatewayAuthorization(requestHeaders),
    undefined,
    requestHeaders,
  );
  return <ConfigView baseline={baseline} />;
}
