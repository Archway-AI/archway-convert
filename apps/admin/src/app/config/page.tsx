import { headers } from "next/headers";
import { openStorePage, type StoreArrival } from "../store-arrival";
import { loadConfigAudit, loadConfigBaseline } from "../../plan";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { ConfigActivityView, ConfigView } from "./view";

export const dynamic = "force-dynamic";

export default async function Page(props: {
  searchParams?: Promise<StoreArrival & { view?: string | string[] }>;
}) {
  const query = await props?.searchParams;
  const view = query?.view;
  const editorView = view === "source" || view === "transfer" ? view : "review";
  const requestHeaders = await headers();
  const returnTo =
    typeof view === "string" && (view === "activity" || view === "source" || view === "transfer")
      ? `/config?view=${view}`
      : "/config";
  const auth = await openStorePage(requestHeaders, returnTo, query, "Settings");
  if (auth.kind === "choose") return auth.page;
  if (auth.kind === "shopify")
    return (
      <ShopifyWorkspaceLoader
        page={view === "activity" ? "config-activity" : "config"}
        configView={editorView}
      />
    );
  if (auth.kind === "denied") {
    if (view === "activity") {
      return (
        <ConfigActivityView audit={{ source: "error", status: auth.status, error: auth.error }} />
      );
    }
    return (
      <ConfigView
        baseline={{
          source: "unavailable",
          status: auth.status,
          error: auth.error,
          notice: "The live profile is unavailable for this session.",
          applyEnabled: false,
        }}
        initialView={editorView}
      />
    );
  }
  const { authorization } = auth;
  const loading = loadConfigBaseline(authorization, undefined, requestHeaders);
  if (view === "activity") {
    const [baseline, audit] = await Promise.all([
      loading,
      loadConfigAudit(authorization, requestHeaders),
    ]);
    const shopDomain = baseline.source === "live" ? baseline.profile.host.shopDomain : undefined;
    return (
      <ConfigActivityView
        audit={audit}
        shopDomain={shopDomain}
        {...(baseline.source !== "unavailable" ? { baseline } : {})}
      />
    );
  }
  return <ConfigView baseline={await loading} initialView={editorView} />;
}
