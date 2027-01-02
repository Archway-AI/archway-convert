import { headers } from "next/headers";
import { openStorePage, type StoreArrival } from "../store-arrival";
import { parseConsoleReturnUrl } from "../../chrome";
import { hasLiveConfigSource, loadConfigBaseline, readConfigAudit } from "../../plan";
import { ReportError } from "../../report-error";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { PromosWorkspace } from "./promos-workspace";

export const dynamic = "force-dynamic";

type Param = string | string[] | undefined;
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

export default async function Promos(props: {
  searchParams?: Promise<StoreArrival & { edit?: Param; new?: Param }>;
}) {
  const query = await props.searchParams;
  const live = hasLiveConfigSource();
  const requestHeaders = live ? await headers() : undefined;
  const auth = await openStorePage(requestHeaders, "/promos", query, "Promos");
  if (auth.kind === "choose") return auth.page;
  if (auth.kind === "shopify")
    return (
      <ShopifyWorkspaceLoader
        page="promos"
        initialEditKey={single(query?.edit)}
        initialNew={query?.new === "1"}
      />
    );
  if (auth.kind === "denied")
    return (
      <ReportError
        title="Promos"
        error={auth.error}
        status={auth.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  const { authorization } = auth;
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
  const audit = baseline.source === "live" ? await readConfigAudit(authorization, "1") : undefined;
  const metadata =
    audit?.status === 200 ? (audit.body as { tenantId: string; timeZone?: string }) : undefined;
  return (
    <PromosWorkspace
      timeZone={
        baseline.source === "live" && metadata?.tenantId === baseline.tenantId
          ? metadata?.timeZone
          : undefined
      }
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
