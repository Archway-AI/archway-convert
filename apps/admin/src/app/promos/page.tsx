import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { needsShopifyClientHydration, resolveServerPageAuthorization } from "../../auth";
import { parseConsoleReturnUrl } from "../../chrome";
import { hasLiveConfigSource, loadConfigBaseline, readConfigAudit } from "../../plan";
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
  let authorization: string | null = null;
  if (requestHeaders) {
    const auth = await resolveServerPageAuthorization(requestHeaders, "/promos");
    if (auth.kind === "redirect") redirect(auth.location);
    if (auth.kind === "denied")
      return (
        <ReportError
          title="Promos"
          error={auth.error}
          status={auth.status}
          consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
        />
      );
    authorization = auth.authorization;
  }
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
