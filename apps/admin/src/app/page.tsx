import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { needsShopifyClientHydration, resolveServerPageAuthorization } from "../auth";
import { parseConsoleReturnUrl } from "../chrome";
import { loadReport } from "../live-data";
import { compare } from "../overview";
import { hasLiveConfigSource, loadConfigBaseline } from "../plan";
import { ReportError } from "../report-error";
import { sample } from "../sample";
import { parseWindowDays } from "../window";
import { ShownStore } from "./draft-store";
import { OverviewWorkspace } from "./experiments/overview-workspace";
import { OverviewReport, reportRows, type OverviewRow } from "./overview-report";
import { ShopifyWorkspaceLoader } from "./shopify-workspace-loader";

/** Synthetic completions and exposures per arm: [control, treatment]. */
const telemetry: Record<string, readonly [readonly [number, number], readonly [number, number]]> = {
  "checkout-pair": [
    [3200, 5000],
    [3390, 5000],
  ],
  "cart-pair": [
    [2400, 4000],
    [2432, 4000],
  ],
  "studio-edit": [
    [1350, 3000],
    [1140, 2400],
  ],
};

export const dynamic = "force-dynamic";
function previewRows(): readonly OverviewRow[] {
  return sample.experiments
    .filter((e) => e.status === "running" && telemetry[e.key])
    .map((e) => {
      const control = e.variants.find((v) => v.isHoldout)!;
      const treatment = e.variants.find((v) => !v.isHoldout)!;
      const [a, b] = telemetry[e.key]!;
      const result = compare(a, b, [control.weight, treatment.weight]);
      return {
        key: e.key,
        name: e.name,
        surface: e.surface,
        status: e.status,
        controlKey: control.variantKey,
        treatmentKey: treatment.variantKey,
        hasSample: true,
        srmWarning: result.status === "Traffic mismatch",
        aovLiftCents: null,
        result,
        decision: null,
      };
    });
}

type Param = string | string[] | undefined;
type DashboardProps = { searchParams?: Promise<{ days?: Param; edit?: Param; new?: Param }> };
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

const failed = (failure: { error?: string; status?: number } = {}) => (
  <ReportError
    title="Overview"
    error={failure.error}
    status={failure.status}
    consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
  />
);

// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Dashboard(): Promise<ReactNode>;
export default async function Dashboard(props: DashboardProps): Promise<ReactNode>;
export default async function Dashboard(props?: DashboardProps) {
  const query = await props?.searchParams;
  const editor = { initialEditKey: single(query?.edit), initialNew: query?.new === "1" };

  if (!hasLiveConfigSource()) {
    const baseline = await loadConfigBaseline(null);
    if (baseline.source !== "sample") return failed();
    const { notice: _notice, ...loaded } = baseline;
    return <OverviewWorkspace {...loaded} {...editor} rows={previewRows()} />;
  }

  const requestHeaders = await headers();
  if (needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader page="overview" {...editor} days={parseWindowDays(query?.days)} />
    );
  const auth = await resolveServerPageAuthorization(requestHeaders, "/");
  if (auth.kind === "redirect") redirect(auth.location);
  if (auth.kind === "denied") return failed(auth);
  const { authorization } = auth;
  if (editor.initialEditKey !== undefined || editor.initialNew) {
    const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
    // A configured store never falls back to an editable sample experiment.
    if (baseline.source !== "live")
      return failed(baseline.source === "unavailable" ? baseline : undefined);
    return <OverviewWorkspace {...baseline} {...editor} rows={[]} />;
  }

  const days = parseWindowDays(query?.days);
  const [report, baseline] = await Promise.all([
    loadReport("analytics/overview", authorization, requestHeaders, days),
    loadConfigBaseline(authorization, undefined, requestHeaders),
  ]);
  if (report.source === "error") return failed(report);
  // Without a reporting API the experiments can still be edited, just without results.
  if (report.source === "preview")
    return baseline.source === "live" ? (
      <OverviewWorkspace {...baseline} {...editor} rows={[]} />
    ) : (
      failed(baseline.source === "unavailable" ? baseline : undefined)
    );
  const { data } = report;
  const rows = reportRows(data);
  if (baseline.source === "live" && baseline.tenantId === data.tenantId)
    return <OverviewWorkspace {...baseline} {...editor} rows={rows} report={data} />;
  return (
    <OverviewReport
      shopDomain={data.shopDomain}
      report={data}
      rows={rows}
      activeCount={data.activeExperimentsCount}
      notice={
        <p className="muted">
          <ShownStore tenantId={data.tenantId} />
          Editing is unavailable because the configuration for this store could not be loaded.
        </p>
      }
    />
  );
}
