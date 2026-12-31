"use client";

import { Disclosure } from "@archwayai/ui/ui";
import {
  Badge,
  Card,
  CardHeader,
  CardTitle,
  DataTable,
  EmptyState,
  MetricStrip,
} from "@archwayai/ui/ui";
import type { ProfileSurvey } from "@archwayai/convert-config";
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
  showTitle?: boolean;
};

export function previewChannels(survey: ProfileSurvey, counts: readonly number[]) {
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
  showTitle = false,
}: SurveyPanelsProps) {
  const settings = survey ?? summary;
  const channels = summary?.options ?? (counts && survey ? previewChannels(survey, counts) : []);
  const total = summary?.responses ?? channels.reduce((sum, c) => sum + c.count, 0);
  const answeredType = (summary ?? settings).questionType;
  const currency = summary?.currencyCode;
  const shown = summary?.impressions?.toLocaleString("en-US") ?? null;
  const answers = total.toLocaleString("en-US");
  const responseRate =
    summary?.impressions && summary.responseRatePct !== null
      ? summary.responseRatePct.toFixed(1) + "%"
      : null;
  return (
    <section className="collection survey-report" aria-label={settings.prompt}>
      {showTitle && <h2>{settings.prompt}</h2>}
      {staged && (
        <p>
          <Badge tone="warn">Draft changes</Badge>
        </p>
      )}
      {(summary || counts) && (
        <MetricStrip
          label={`Last ${days} days`}
          items={[
            { label: "Shown", value: shown },
            { label: "Answers", value: answers },
            { label: "Response rate", value: responseRate },
            { label: "Order subtotal", value: null },
            { label: "Follow-up answers", value: summary?.clarificationsCount ?? null },
          ]}
        />
      )}
      {summary?.nps && total > 0 && (
        <MetricStrip
          label={`Recommendation groups in the last ${days} days`}
          items={[
            {
              label: "Recommendation score",
              value:
                summary.nps.score === null
                  ? null
                  : (summary.nps.score > 0 ? "+" : "") + summary.nps.score,
            },
            { label: "Promoters", value: summary.nps.promoters.toLocaleString("en-US") },
            { label: "Passives", value: summary.nps.passives.toLocaleString("en-US") },
            { label: "Detractors", value: summary.nps.detractors.toLocaleString("en-US") },
          ]}
        />
      )}
      {total === 0 ? (
        <EmptyState title={emptyNote} className="convert-list-empty" />
      ) : (
        <>
          {answeredType === "date" && summary ? (
            <Card>
              <CardHeader className="answer-heading">
                <CardTitle>Date question · {summary.prompt}</CardTitle>
              </CardHeader>
              <dl className="survey-date-facts">
                <dt>Shown</dt>
                <dd>{shown ?? "-"}</dd>
                <dt>Answers</dt>
                <dd>{answers}</dd>
                <dt>Response rate</dt>
                <dd>{responseRate ?? "-"}</dd>
              </dl>
            </Card>
          ) : summary?.nps ? (
            <Card>
              <CardHeader className="answer-heading">
                <CardTitle>Answers</CardTitle>
              </CardHeader>
              <DataTable
                label="Recommendation score"
                rows={[
                  { label: "9 or 10", count: summary.nps.promoters },
                  { label: "7 or 8", count: summary.nps.passives },
                  { label: "0 to 6", count: summary.nps.detractors },
                ]}
                rowId={(row) => row.label}
                columns={[
                  { id: "score", label: "Score", phone: "primary", cell: (row) => row.label },
                  {
                    id: "answers",
                    label: "Answers",
                    phone: "value",
                    align: "right",
                    cell: (row) => row.count.toLocaleString("en-US"),
                  },
                ]}
              />
            </Card>
          ) : (
            channels.length > 0 && (
              <Card>
                <CardHeader className="answer-heading">
                  <CardTitle>Answers</CardTitle>
                </CardHeader>
                <DataTable
                  label="Answers"
                  rows={channels}
                  rowId={(channel) => channel.key}
                  columns={[
                    {
                      id: "answer",
                      label: "Answer",
                      phone: "primary",
                      cell: (channel) => channel.label,
                    },
                    {
                      id: "share",
                      width: "36%",
                      label: "Share",
                      phone: "secondary",
                      cell: ({ label, sharePct }) => (
                        <div className="answer-share">
                          <meter aria-label={label} value={sharePct} max={100} />
                          <span className="sr-only">{Number(sharePct.toFixed(1))}%</span>
                        </div>
                      ),
                    },
                    {
                      id: "count",
                      label: "Answers",
                      phone: "value",
                      align: "right",
                      cell: ({ count }) => count.toLocaleString("en-US"),
                    },
                    ...(currency
                      ? [
                          {
                            id: "subtotal",
                            label: "Order subtotal",
                            phone: "extra" as const,
                            align: "right" as const,
                            cell: (channel: (typeof channels)[number]) =>
                              channel.attributedRevenueCents === null
                                ? "-"
                                : formatMinorUnitsMoney(channel.attributedRevenueCents, currency),
                          },
                        ]
                      : []),
                    ...(answeredType !== "multi_response" &&
                    channels.some(({ clarificationsCount }) => clarificationsCount != null)
                      ? [
                          {
                            id: "followups",
                            label: "Follow-up answers",
                            phone: "extra" as const,
                            align: "right" as const,
                            cell: (channel: (typeof channels)[number]) =>
                              channel.clarificationsCount ?? "-",
                          },
                        ]
                      : []),
                  ]}
                />
              </Card>
            )
          )}
          {summary && !currency && channels.length > 0 && (
            <p className="muted">
              Order revenue is hidden because responses use multiple currencies or have no currency
              recorded.
            </p>
          )}
          {answeredType === "multi_response" && (
            <p className="muted">
              Each answer gets the whole order subtotal. Totals overlap across answers, so do not
              add them together.
            </p>
          )}
        </>
      )}
      <Disclosure className="technical" summary="For developers">
        {answeredType === "multi_response" &&
          channels.map(
            (channel) =>
              channel.clarificationsCount != null && (
                <p key={channel.key}>
                  {channel.label} · Follow-up answers {channel.clarificationsCount}
                </p>
              ),
          )}
        <p>
          Key: <code>{survey?.key ?? summary?.surveyKey}</code>
        </p>
        <p>
          Placement: {formatSlot(settings.slot)} <code>{settings.slot}</code>
        </p>
        {survey && (
          <>
            <SurveySettings survey={survey} />
            <p>
              Metafield target:{" "}
              <code>
                {survey.metafieldNamespace}.{survey.metafieldKey}
              </code>
            </p>
          </>
        )}
      </Disclosure>
    </section>
  );
}
