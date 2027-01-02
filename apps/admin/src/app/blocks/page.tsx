import { headers } from "next/headers";
import type { ReactNode } from "react";
import { openStorePage, type StoreArrival } from "../store-arrival";
import { parseConsoleReturnUrl } from "../../chrome";
import { hasLiveConfigSource, loadConfigBaseline } from "../../plan";
import { ReportError } from "../../report-error";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { BlocksWorkspace } from "./blocks-workspace";

export const dynamic = "force-dynamic";

type Param = string | string[] | undefined;
type BlocksProps = { searchParams?: Promise<StoreArrival & { edit?: Param; new?: Param }> };
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Blocks(): Promise<ReactNode>;
export default async function Blocks(props: BlocksProps): Promise<ReactNode>;
export default async function Blocks(props?: BlocksProps) {
  const query = await props?.searchParams;
  const live = hasLiveConfigSource();
  const requestHeaders = live ? await headers() : undefined;
  const auth = await openStorePage(requestHeaders, "/blocks", query, "Blocks");
  if (auth.kind === "choose") return auth.page;
  if (auth.kind === "shopify")
    return (
      <ShopifyWorkspaceLoader
        page="blocks"
        initialEditKey={single(query?.edit)}
        initialNew={query?.new === "1"}
      />
    );
  if (auth.kind === "denied")
    return (
      <ReportError
        title="Blocks"
        error={auth.error}
        status={auth.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  const { authorization } = auth;
  const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
  // A configured store never falls back to editable sample blocks.
  if (baseline.source === "unavailable" || (live && baseline.source !== "live"))
    return (
      <ReportError
        title="Blocks"
        error={baseline.source === "unavailable" ? baseline.error : undefined}
        status={baseline.source === "unavailable" ? baseline.status : undefined}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  return (
    <BlocksWorkspace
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
