import { Badge, Card } from "@archwayai/ui/ui";
import type { ProfileSurvey } from "@archwayai/convert-config";
import type { ReactNode } from "react";
import type { LiveSurveysSummaryResponse } from "../../live-data";
import { formatMinorUnitsMoney } from "../../money";
import { Sep } from "../../sep";
import { formatSlot } from "../../slots";
import { isChoice, questionTypeLabel } from "../config/survey-builder";

export type SurveySummary = LiveSurveysSummaryResponse["surveys"][number];

type SurveyPanelsProps = (
  | {
      /** The saved or drafted settings, shown in place of the copy the report carries. */
      survey: ProfileSurvey;
      summary?: SurveySummary | undefined;
    }
  | { survey?: undefined; summary: SurveySummary }
) & {
  /** Synthetic responses per option, then Other. Preview only. */
  counts?: readonly number[] | undefined;
  days?: number;
  /** Shown in place of a breakdown when there is nothing to report. */
  emptyNote?: string;
  staged?: boolean;
  actions?: ReactNode;
};

function previewChannels(survey: ProfileSurvey, counts: readonly number[]) {
  if (!isChoice(survey.questionType ?? "single_choice")) return [];
  const channels = [
    ...survey.options.map((o) => o.label),
    ...(survey.allowOther ? [survey.otherLabel ?? "Other"] : []),
  ].map((label, i) => ({ label, n: counts[i] ?? 0 }));
  const total = channels.reduce((sum, { n }) => sum + n, 0);
  return channels.map(({ label, n }) => ({
    key: label,
    label,
    count: n,
    sharePct: total ? Math.round((n / total) * 100) : 0,
    clarificationsCount: null,
    attributedRevenueCents: null,
  }));
}

function SummaryMetrics({ summary }: { summary: SurveySummary }) {
  return (
    <dl>
      {[
        ["Impressions", summary.impressions],
        ["Responses", summary.responses],
        [
          "Response rate",
          summary.impressions && summary.responseRatePct !== null
            ? summary.responseRatePct.toFixed(1) + "%"
            : "-",
        ],
        ["Follow-up answers", summary.clarificationsCount],
      ].map(([label, value]) => (
        <div className="between channel" key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SurveySettings({ survey }: { survey: ProfileSurvey }) {
  return (
    <>
      <p>
        Randomize options
        <Sep />
        {survey.randomizeOptions ? "On" : "Off"}
      </p>
      <p>
        Other option
        <Sep />
        {survey.allowOther ? "On" : "Off"}
      </p>
    </>
  );
}

export function SurveyPanels({
  survey,
  summary,
  counts,
  days = 30,
  emptyNote = "No responses yet",
  staged = false,
  actions,
}: SurveyPanelsProps) {
  const settings = survey ?? summary;
  const channels = summary?.options ?? (counts && survey ? previewChannels(survey, counts) : []);
  const total = summary?.responses ?? channels.reduce((sum, c) => sum + c.count, 0);
  const answeredType = (summary ?? settings).questionType;
  const currency = summary?.currencyCode;
  return (
    <div className="columns">
      <Card className="panel">
        <div className="row">
          <Badge tone={settings.enabled ? "ok" : "neutral"}>
            {settings.enabled ? "Enabled" : "Disabled"}
          </Badge>
          <Badge>{questionTypeLabel(settings.questionType ?? "single_choice")}</Badge>
          {staged && <Badge tone="warn">Draft changes</Badge>}
        </div>
        <h2 className="prompt">{settings.prompt}</h2>
        <p>{formatSlot(settings.slot)}</p>
        {summary ? (
          <SummaryMetrics summary={summary} />
        ) : (
          survey && <SurveySettings survey={survey} />
        )}
        {actions}
        <details className="technical">
          <summary>Technical details</summary>
          <p>
            Key: <code>{survey?.key ?? summary?.surveyKey}</code>
          </p>
          <p>
            Slot: <code>{settings.slot}</code>
          </p>
          {survey && (
            <p>
              Metafield target:{" "}
              <code>
                {survey.metafieldNamespace}.{survey.metafieldKey}
              </code>
            </p>
          )}
        </details>
      </Card>
      <Card className="panel">
        {summary?.nps ? (
          <>
            <h2>
              Net Promoter Score{" "}
              {summary.nps.score === null
                ? "-"
                : (summary.nps.score > 0 ? "+" : "") + summary.nps.score}
            </h2>
            <dl>
              {(["promoters", "passives", "detractors"] as const).map((k) => (
                <div className="between channel" key={k}>
                  <dt>{k.charAt(0).toUpperCase() + k.slice(1)}</dt>
                  <dd>{summary.nps![k]}</dd>
                </div>
              ))}
            </dl>
          </>
        ) : (
          <h2>{channels.length ? "Answer breakdown" : "Responses"}</h2>
        )}
        {summary || counts ? (
          <p className="muted">
            {total} {total === 1 ? "response" : "responses"}
            <Sep />
            Last {days} days
          </p>
        ) : (
          <p className="muted">{emptyNote}</p>
        )}
        {summary && summary.responses > 0 && !currency && channels.length > 0 && (
          <p className="muted">
            Order revenue is hidden because responses use multiple currencies or have no currency
            recorded.
          </p>
        )}
        {answeredType === "multi_response" && (
          <p className="muted">
            Each selected answer gets credit for the full order subtotal. Totals overlap across
            answers, so do not add them together.
          </p>
        )}
        {channels.map((channel) => {
          const { key, label, count: n, sharePct, clarificationsCount } = channel;
          const revenue = channel.attributedRevenueCents;
          return (
            <div className="channel" key={key}>
              <div className="between">
                {label}
                <span>
                  {n}
                  <Sep />
                  {Number(sharePct.toFixed(1))}%
                  {typeof currency === "string" && (
                    <>
                      <Sep />
                      {revenue === null
                        ? "Revenue unavailable"
                        : formatMinorUnitsMoney(revenue, currency)}
                    </>
                  )}
                  {clarificationsCount !== null && clarificationsCount > 0 && (
                    <>
                      <Sep />
                      {clarificationsCount} {clarificationsCount === 1 ? "follow-up" : "follow-ups"}
                    </>
                  )}
                </span>
              </div>
              <meter aria-label={label} value={sharePct} max={100} />
            </div>
          );
        })}
      </Card>
    </div>
  );
}
