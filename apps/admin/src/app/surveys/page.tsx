import { Badge } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { consoleOidcMode } from "../../auth";
import { gatewayAuthorization } from "../../http";
import { loadReport } from "../../live-data";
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
  if (report.source === "error") return <ReportError title="Surveys" error={report.error} />;
  if (report.source === "live")
    return (
      <>
        <div className="between">
          <h1>Surveys</h1>
          <Badge>Last {report.data.days} days</Badge>
        </div>
        {report.data.surveys.length === 0 && <p>No surveys for this workspace.</p>}
        {report.data.surveys.map((summary) => (
          <SurveyPanels key={summary.surveyKey} summary={summary} days={report.data.days} />
        ))}
      </>
    );

  return (
    <>
      <div className="between">
        <h1>Surveys</h1>
        <Badge>Preview data</Badge>
      </div>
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
