import { headers } from "next/headers";
import { gatewayAuthorization } from "../../http";
import { loadConfigBaseline } from "../../plan";
import { ConfigView } from "./view";

export const dynamic = "force-dynamic";

export default async function Page() {
  const baseline = await loadConfigBaseline(gatewayAuthorization(await headers()));
  return <ConfigView baseline={baseline} />;
}
