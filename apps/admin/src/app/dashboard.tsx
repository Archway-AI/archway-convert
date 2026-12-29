import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { MAX_COUNT } from "./config/experiment-builder";

import { needsShopifyClientHydration, resolveServerPageAuthorization } from "../auth";
import { parseConsoleReturnUrl } from "../chrome";
import { loadReport } from "../live-data";
import { compare } from "../overview";
import { hasLiveConfigSource, loadConfigBaseline } from "../plan";
import { ReportError } from "../report-error";
import { sample } from "../sample";
import { parseWindowDays } from "../window";
import { OverviewWorkspace } from "./experiments/overview-workspace";
import { reportRows, type OverviewRow } from "./overview-rows";
import { OverviewReport } from "./overview-report";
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
        exposures: a[1] + b[1],
        hasSample: true,
        srmWarning: result.status === "Traffic mismatch",
        aovLiftCents: null,
        result,
        decision: null,
      };
    });
}

type Param = string | string[] | undefined;
export type DashboardProps = {
  searchParams?: Promise<{
    days?: Param;
    edit?: Param;
    new?: Param;
    preview?: Param;
    visitors?: Param;
  }>;
};
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

export async function dashboard(props: DashboardProps | undefined, returnTo: string) {
  const failed = (failure: { error?: string; status?: number } = {}) => (
    <ReportError
      title={returnTo === "/" ? "Overview" : "Experiments"}
      error={failure.error}
      status={failure.status}
      consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
    />
  );

  const query = await props?.searchParams;
  const visitors = single(query?.visitors);
  const plannedVisitors =
    query?.new === "1" && visitors && /^[1-9]\d*$/.test(visitors) && Number(visitors) <= MAX_COUNT
      ? visitors
      : undefined;
  const editor = {
    plannedVisitors,
    initialEditKey: single(query?.edit),
    initialNew: query?.new === "1",
  };

  if (!hasLiveConfigSource()) {
    const baseline = await loadConfigBaseline(null);
    if (baseline.source !== "sample") return failed();
    if (
      returnTo === "/experiments" &&
      query?.preview === "1" &&
      baseline.profile.host.adapter === "shopify"
    ) {
      const rows = previewRows();
      return (
        <OverviewReport
          preview
          sample
          rows={rows}
          activeCount={rows.length}
          shopDomain={baseline.profile.host.shopDomain}
        />
      );
    }
    const { notice: _notice, ...loaded } = baseline;
    return <OverviewWorkspace {...loaded} {...editor} rows={previewRows()} />;
  }

  const requestHeaders = await headers();
  if (needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader page="overview" {...editor} days={parseWindowDays(query?.days)} />
    );
  const auth = await resolveServerPageAuthorization(requestHeaders, returnTo);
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
      configUnavailable
    />
  );
}
