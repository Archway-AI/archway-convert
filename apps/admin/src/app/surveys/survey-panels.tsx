import { Badge, Card } from "@archwayai/ui/ui";
import type { ProfileSurvey } from "@archwayai/convert-config";
import type { ReactNode } from "react";
import type { LiveSurveysSummaryResponse } from "../../live-data";
import { formatMinorUnitsMoney } from "../../money";
import { Sep } from "../../sep";
import { formatSlot } from "../../slots";
import { isChoice } from "../config/survey-builder";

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
        ["2-step clarifications", summary.clarificationsCount],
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
      <div className="entry">
        <p>Metafield target</p>
        <code>
          {survey.metafieldNamespace}.{survey.metafieldKey}
        </code>
      </div>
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
          <Badge>{(settings.questionType ?? "single_choice").replaceAll("_", " ")}</Badge>
          {staged && <Badge tone="warn">Unsaved draft</Badge>}
          {survey && <code>{survey.key}</code>}
        </div>
        <h2 className="prompt">{settings.prompt}</h2>
        <p>
          {formatSlot(settings.slot)} <code className="muted">{settings.slot}</code>
        </p>
        {summary ? (
          <SummaryMetrics summary={summary} />
        ) : (
          survey && <SurveySettings survey={survey} />
        )}
        {actions}
      </Card>
      <Card className="panel">
        {summary?.nps ? (
          <>
            <h2>
              NPS Score{" "}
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
          <h2>{channels.length ? "Channel breakdown" : "Response summary"}</h2>
        )}
        {summary || counts ? (
          <p className="muted">
            {total} responses
            <Sep />
            Last {days} days
          </p>
        ) : (
          <p className="muted">{emptyNote}</p>
        )}
        {summary && summary.responses > 0 && !currency && channels.length > 0 && (
          <p className="muted">Attributed revenue unavailable (mixed or missing currency).</p>
        )}
        {answeredType === "multi_response" && (
          <p className="muted">
            Multiple-choice answers each receive full order subtotal attribution; totals overlap and
            do not sum to store revenue.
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
                      {clarificationsCount}{" "}
                      {clarificationsCount === 1 ? "clarification" : "clarifications"}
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
