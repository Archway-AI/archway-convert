import { Badge } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { consoleOidcMode } from "../../auth";
import { parseConsoleReturnUrl } from "../../chrome";
import { gatewayAuthorization } from "../../http";
import { loadReport } from "../../live-data";
import { PageHeader } from "../../page-header";
import { ReportError } from "../../report-error";
import { sample } from "../../sample";
import { SurveyPanels } from "./survey-panels";
import { Sep } from "../../sep";

/** Synthetic aggregated responses per option, then Other. */
const counts = [210, 135, 85, 45, 25];

export const dynamic = "force-dynamic";
export default async function Surveys() {
  const requestHeaders =
    process.env.CONVERT_API_URL || consoleOidcMode() !== "off" ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const report = await loadReport("surveys/summary", authorization, requestHeaders);
  if (report.source === "error")
    return (
      <ReportError
        title="Surveys"
        error={report.error}
        status={report.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  if (report.source === "live")
    return (
      <>
        <PageHeader title="Surveys" sample={false} shopDomain={report.data.shopDomain}>
          <Badge>Last {report.data.days} days</Badge>
        </PageHeader>
        {report.data.surveys.length === 0 && <p>No surveys for this workspace.</p>}
        {report.data.surveys.map((summary) => (
          <SurveyPanels key={summary.surveyKey} summary={summary} days={report.data.days} />
        ))}
      </>
    );

  return (
    <>
      <PageHeader title="Surveys" sample />
      <p className="muted">
        Thank you
        <Sep />
        First-order attribution
      </p>
      {sample.surveys.map((s) => (
        <SurveyPanels key={s.key} survey={s} counts={counts} />
      ))}
    </>
  );
}
