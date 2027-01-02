import { headers } from "next/headers";
import type { ReactNode } from "react";
import { openStorePage, type StoreArrival } from "../store-arrival";
import { parseConsoleReturnUrl } from "../../chrome";
import { hasLiveConfigSource, loadConfigBaseline } from "../../plan";
import { ReportError } from "../../report-error";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { RulesetsWorkspace } from "./rulesets-workspace";

export const dynamic = "force-dynamic";

type Param = string | string[] | undefined;
type RulesetsProps = {
  searchParams?: Promise<StoreArrival & { check?: Param; edit?: Param; new?: Param }>;
};
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Rulesets(): Promise<ReactNode>;
export default async function Rulesets(props: RulesetsProps): Promise<ReactNode>;
export default async function Rulesets(props?: RulesetsProps) {
  const query = await props?.searchParams;
  const live = hasLiveConfigSource();
  const requestHeaders = live ? await headers() : undefined;
  const auth = await openStorePage(requestHeaders, "/rulesets", query, "Offer rules");
  if (auth.kind === "choose") return auth.page;
  if (auth.kind === "shopify")
    return (
      <ShopifyWorkspaceLoader
        page="rulesets"
        initialEditKey={single(query?.edit)}
        initialNew={query?.new === "1"}
      />
    );
  if (auth.kind === "denied")
    return (
      <ReportError
        title="Offer rules"
        error={auth.error}
        status={auth.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  const { authorization } = auth;
  const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
  // A configured store never falls back to editable sample rulesets.
  if (baseline.source === "unavailable" || (live && baseline.source !== "live"))
    return (
      <ReportError
        title="Offer rules"
        error={baseline.source === "unavailable" ? baseline.error : undefined}
        status={baseline.source === "unavailable" ? baseline.status : undefined}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  return (
    <RulesetsWorkspace
      initialCheck={query?.check === "1"}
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
