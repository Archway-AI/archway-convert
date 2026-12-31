import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { needsShopifyClientHydration, resolveServerPageAuthorization } from "../../auth";
import { loadConfigAudit, loadConfigBaseline } from "../../plan";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { ConfigActivityView, ConfigView } from "./view";

export const dynamic = "force-dynamic";

export default async function Page(props: {
  searchParams?: Promise<{ view?: string | string[] }>;
}) {
  const view = (await props?.searchParams)?.view;
  const editorView = view === "source" || view === "transfer" ? view : "review";
  const requestHeaders = await headers();
  if (needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader
        page={view === "activity" ? "config-activity" : "config"}
        configView={editorView}
      />
    );
  const returnTo =
    typeof view === "string" && (view === "activity" || view === "source" || view === "transfer")
      ? `/config?view=${view}`
      : "/config";
  const auth = await resolveServerPageAuthorization(requestHeaders, returnTo);
  if (auth.kind === "redirect") redirect(auth.location);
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
