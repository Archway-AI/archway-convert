import { Badge, Card } from "@archwayai/ui/ui";
import type { ProfileSurvey } from "@archwayai/convert-config";
import { Sep } from "../../sep";
import { formatSlot } from "../../slots";
import type { LiveSurveysSummaryResponse } from "../../live-data";

type Summary = LiveSurveysSummaryResponse["surveys"][number];
type Preview = { survey: ProfileSurvey; counts: readonly number[] };

function previewChannels({ survey, counts }: Preview) {
  const channels = [
    ...survey.options.map((o) => o.label),
    ...(survey.allowOther ? ["Other"] : []),
  ].map((label, i) => ({ label, n: counts[i] ?? 0 }));
  const total = channels.reduce((sum, { n }) => sum + n, 0);
  return channels.map(({ label, n }) => ({
    key: label,
    label,
    count: n,
    sharePct: total ? Math.round((n / total) * 100) : 0,
    clarificationsCount: null,
  }));
}

export function SurveyPanels(props: Preview | { summary: Summary; days?: number }) {
  const summary = "summary" in props ? props.summary : null;
  const days = "summary" in props ? (props.days ?? 30) : 30;
  const survey = "summary" in props ? props.summary : props.survey;
  const channels = "summary" in props ? props.summary.options : previewChannels(props);
  const total = summary?.responses ?? channels.reduce((sum, c) => sum + c.count, 0);
  return (
    <div className="columns">
      <Card className="panel">
        <Badge tone={survey.enabled ? "ok" : "neutral"}>
          {survey.enabled ? "Enabled" : "Disabled"}
        </Badge>
        <Badge>{(survey.questionType ?? "single_choice").replaceAll("_", " ")}</Badge>
        <h2 className="prompt">{survey.prompt}</h2>
        <p>
          {formatSlot(survey.slot)} <code className="muted">{survey.slot}</code>
        </p>
        {"summary" in props ? (
          <>
            <dl>
              {[
                ["Impressions", props.summary.impressions],
                ["Responses", props.summary.responses],
                [
                  "Response rate",
                  props.summary.impressions && props.summary.responseRatePct !== null
                    ? props.summary.responseRatePct.toFixed(1) + "%"
                    : "-",
                ],
                ["2-step clarifications", props.summary.clarificationsCount],
              ].map(([label, value]) => (
                <div className="between channel" key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </>
        ) : (
          <>
            <p>
              Randomize options
              <Sep />
              {props.survey.randomizeOptions ? "On" : "Off"}
            </p>
            <p>
              Other option
              <Sep />
              {props.survey.allowOther ? "On" : "Off"}
            </p>
            <div className="entry">
              <p>Metafield target</p>
              <code>
                {props.survey.metafieldNamespace}.{props.survey.metafieldKey}
              </code>
            </div>
          </>
        )}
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
        <p className="muted">
          {total} responses
          <Sep />
          Last {days} days
        </p>
        {channels.map(({ key, label, count: n, sharePct, clarificationsCount }) => (
          <div className="channel" key={key}>
            <div className="between">
              {label}
              <span>
                {n}
                <Sep />
                {Number(sharePct.toFixed(1))}%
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
        ))}
      </Card>
    </div>
  );
}
