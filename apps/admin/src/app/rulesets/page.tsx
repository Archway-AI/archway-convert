import { headers } from "next/headers";
import type { ReactNode } from "react";
import { needsShopifyClientHydration } from "../../auth";
import { parseConsoleReturnUrl } from "../../chrome";
import { gatewayAuthorization } from "../../http";
import { hasLiveConfigSource, loadConfigBaseline } from "../../plan";
import { ReportError } from "../../report-error";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { RulesetsWorkspace } from "./rulesets-workspace";

export const dynamic = "force-dynamic";

type Param = string | string[] | undefined;
type RulesetsProps = { searchParams?: Promise<{ edit?: Param; new?: Param }> };
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Rulesets(): Promise<ReactNode>;
export default async function Rulesets(props: RulesetsProps): Promise<ReactNode>;
export default async function Rulesets(props?: RulesetsProps) {
  const query = await props?.searchParams;
  const live = hasLiveConfigSource();
  const requestHeaders = live ? await headers() : undefined;
  if (requestHeaders && needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader
        page="rulesets"
        initialEditKey={single(query?.edit)}
        initialNew={query?.new === "1"}
      />
    );
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
  // A configured store never falls back to editable sample rulesets.
  if (baseline.source === "unavailable" || (live && baseline.source !== "live"))
    return (
      <ReportError
        title="Rulesets"
        error={baseline.source === "unavailable" ? baseline.error : undefined}
        status={baseline.source === "unavailable" ? baseline.status : undefined}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  return (
    <RulesetsWorkspace
      source={baseline.source}
      version={baseline.version}
      digest={baseline.digest}
      profile={baseline.profile}
      applyEnabled={baseline.applyEnabled}
      tenantId={baseline.source === "live" ? baseline.tenantId : undefined}
      initialEditKey={single(query?.edit)}
      initialNew={query?.new === "1"}
    />
  );
}
