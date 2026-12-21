import { headers } from "next/headers";
import { needsShopifyClientHydration } from "../../auth";
import { parseConsoleReturnUrl } from "../../chrome";
import { gatewayAuthorization } from "../../http";
import { hasLiveConfigSource, loadConfigBaseline } from "../../plan";
import { ReportError } from "../../report-error";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { PromosWorkspace } from "./promos-workspace";

export const dynamic = "force-dynamic";

type Param = string | string[] | undefined;
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

export default async function Promos(props: {
  searchParams?: Promise<{ edit?: Param; new?: Param }>;
}) {
  const query = await props.searchParams;
  const live = hasLiveConfigSource();
  const requestHeaders = live ? await headers() : undefined;
  if (requestHeaders && needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader
        page="promos"
        initialEditKey={single(query?.edit)}
        initialNew={query?.new === "1"}
      />
    );
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
  // A configured store never falls back to editable sample promos.
  if (baseline.source === "unavailable" || (live && baseline.source === "sample"))
    return (
      <ReportError
        title="Promos"
        error={baseline.source === "unavailable" ? baseline.error : undefined}
        status={baseline.source === "unavailable" ? baseline.status : undefined}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  return (
    <PromosWorkspace
      source={baseline.source}
      version={baseline.version}
      digest={baseline.digest}
      profile={baseline.profile}
      applyEnabled={baseline.applyEnabled}
      tenantId={baseline.source === "live" ? baseline.tenantId : undefined}
      initialEditKey={single(query?.edit)}
      initialNew={query?.new === "1"}
      now={Date.now()}
    />
  );
}
