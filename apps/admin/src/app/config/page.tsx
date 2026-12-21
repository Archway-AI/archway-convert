import { headers } from "next/headers";
import { needsShopifyClientHydration } from "../../auth";
import { gatewayAuthorization } from "../../http";
import { loadConfigAudit, loadConfigBaseline } from "../../plan";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { ConfigActivityView, ConfigView } from "./view";

export const dynamic = "force-dynamic";

export default async function Page(props: {
  searchParams?: Promise<{ view?: string | string[] }>;
}) {
  const view = (await props?.searchParams)?.view;
  const requestHeaders = await headers();
  if (needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader
        page={view === "activity" ? "config-activity" : "config"}
        configView={view === "source" ? "source" : "review"}
      />
    );
  const authorization = gatewayAuthorization(requestHeaders);
  const loading = loadConfigBaseline(authorization, undefined, requestHeaders);
  if (view === "activity") {
    const [baseline, audit] = await Promise.all([
      loading,
      loadConfigAudit(authorization, requestHeaders),
    ]);
    const shopDomain = baseline.source === "live" ? baseline.profile.host.shopDomain : undefined;
    return <ConfigActivityView audit={audit} shopDomain={shopDomain} />;
  }
  return (
    <ConfigView baseline={await loading} initialView={view === "source" ? "source" : "review"} />
  );
}
