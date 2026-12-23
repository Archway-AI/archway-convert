import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { needsShopifyClientHydration, resolveServerPageAuthorization } from "../../auth";
import { parseConsoleReturnUrl } from "../../chrome";
import { hasLiveConfigSource, loadConfigBaseline } from "../../plan";
import { ReportError } from "../../report-error";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { LandingPagesWorkspace } from "./landing-pages-workspace";

export const dynamic = "force-dynamic";

type Param = string | string[] | undefined;
type LandingProps = { searchParams?: Promise<{ edit?: Param; new?: Param }> };
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Landing(): Promise<ReactNode>;
export default async function Landing(props: LandingProps): Promise<ReactNode>;
export default async function Landing(props?: LandingProps) {
  const query = await props?.searchParams;
  const live = hasLiveConfigSource();
  const requestHeaders = live ? await headers() : undefined;
  if (requestHeaders && needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader
        page="landing-pages"
        initialEditKey={single(query?.edit)}
        initialNew={query?.new === "1"}
      />
    );
  let authorization: string | null = null;
  if (requestHeaders) {
    const auth = await resolveServerPageAuthorization(requestHeaders, "/landing-pages");
    if (auth.kind === "redirect") redirect(auth.location);
    if (auth.kind === "denied")
      return (
        <ReportError
          title="Landing pages"
          error={auth.error}
          status={auth.status}
          consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
        />
      );
    authorization = auth.authorization;
  }
  const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
  // A configured store never falls back to editable sample landing pages.
  if (baseline.source === "unavailable" || (live && baseline.source !== "live"))
    return (
      <ReportError
        title="Landing pages"
        error={baseline.source === "unavailable" ? baseline.error : undefined}
        status={baseline.source === "unavailable" ? baseline.status : undefined}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  return (
    <LandingPagesWorkspace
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
