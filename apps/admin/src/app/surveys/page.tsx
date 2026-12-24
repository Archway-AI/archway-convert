import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { needsShopifyClientHydration, resolveServerPageAuthorization } from "../../auth";
import { parseConsoleReturnUrl } from "../../chrome";
import { loadReport } from "../../live-data";
import { PageHeader } from "../../page-header";
import { hasLiveConfigSource, loadConfigBaseline } from "../../plan";
import { ReportError } from "../../report-error";
import { parseWindowDays } from "../../window";
import { DateWindow } from "../date-window";
import { ShownStore } from "../draft-store";
import { ShopifyWorkspaceLoader } from "../shopify-workspace-loader";
import { SurveyPanels } from "./survey-panels";
import { SurveysWorkspace } from "./surveys-workspace";

/** Synthetic aggregated responses per option, then Other. */
const counts = [210, 135, 85, 45, 25];

export const dynamic = "force-dynamic";

type Param = string | string[] | undefined;
type SurveysProps = { searchParams?: Promise<{ days?: Param; edit?: Param; new?: Param }> };
const single = (value: Param) => (typeof value === "string" && value ? value : undefined);

const failed = (failure: { error?: string; status?: number } = {}) => (
  <ReportError
    title="Surveys"
    error={failure.error}
    status={failure.status}
    consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
  />
);

// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Surveys(): Promise<ReactNode>;
export default async function Surveys(props: SurveysProps): Promise<ReactNode>;
export default async function Surveys(props?: SurveysProps) {
  const query = await props?.searchParams;
  const editor = { initialEditKey: single(query?.edit), initialNew: query?.new === "1" };

  if (!hasLiveConfigSource()) {
    const baseline = await loadConfigBaseline(null);
    if (baseline.source !== "sample") return failed();
    const { notice: _notice, ...sample } = baseline;
    return <SurveysWorkspace {...sample} {...editor} counts={counts} />;
  }

  const requestHeaders = await headers();
  if (needsShopifyClientHydration(requestHeaders))
    return (
      <ShopifyWorkspaceLoader page="surveys" {...editor} days={parseWindowDays(query?.days)} />
    );
  const auth = await resolveServerPageAuthorization(requestHeaders, "/surveys");
  if (auth.kind === "redirect") redirect(auth.location);
  if (auth.kind === "denied") return failed(auth);
  const { authorization } = auth;
  if (editor.initialEditKey !== undefined || editor.initialNew) {
    const baseline = await loadConfigBaseline(authorization, undefined, requestHeaders);
    // A configured store never falls back to an editable sample survey.
    if (baseline.source !== "live")
      return failed(baseline.source === "unavailable" ? baseline : undefined);
    return <SurveysWorkspace {...baseline} {...editor} />;
  }

  const days = parseWindowDays(query?.days);
  const [report, baseline] = await Promise.all([
    loadReport("surveys/summary", authorization, requestHeaders, days),
    loadConfigBaseline(authorization, undefined, requestHeaders),
  ]);
  if (report.source === "error") return failed(report);
  if (baseline.source === "unavailable") return failed(baseline);
  // Without a reporting API the surveys can still be edited, just without response numbers.
  if (report.source === "preview")
    return baseline.source === "live" ? <SurveysWorkspace {...baseline} {...editor} /> : failed();
  const { tenantId, shopDomain, surveys } = report.data;
  if (baseline.source === "live" && baseline.tenantId === tenantId)
    return (
      <SurveysWorkspace {...baseline} {...editor} summaries={surveys} days={report.data.days} />
    );
  return (
    <>
      <ShownStore tenantId={tenantId} />
      <PageHeader title="Surveys" sample={false} shopDomain={shopDomain}>
        <DateWindow basePath="/surveys" days={report.data.days} />
      </PageHeader>
      <p className="muted">
        Editing is unavailable because the configuration for this store could not be loaded.
      </p>
      {surveys.length === 0 && <p>No surveys for this workspace.</p>}
      {surveys.map((summary) => (
        <SurveyPanels key={summary.surveyKey} summary={summary} days={report.data.days} />
      ))}
    </>
  );
}
