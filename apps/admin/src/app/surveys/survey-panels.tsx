import { Badge, Card } from "@archwayai/ui/ui";
import type { ProfileSurvey } from "@archwayai/convert-config";
import { Sep } from "../../sep";

export function SurveyPanels({
  survey,
  counts,
}: {
  survey: ProfileSurvey;
  counts: readonly number[];
}) {
  const channels = [
    ...survey.options.map((o) => o.label),
    ...(survey.allowOther ? ["Other"] : []),
  ].map((label, i) => ({ label, n: counts[i] ?? 0 }));
  const total = channels.reduce((sum, { n }) => sum + n, 0);
  return (
    <div className="columns">
      <Card className="panel">
        <Badge tone={survey.enabled ? "ok" : "neutral"}>
          {survey.enabled ? "Enabled" : "Disabled"}
        </Badge>
        <h2 className="prompt">{survey.prompt}</h2>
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
      </Card>
      <Card className="panel">
        <h2>Channel breakdown</h2>
        <p className="muted">
          {total} responses
          <Sep />
          Last 30 days
        </p>
        {channels.map(({ label, n }) => (
          <div className="channel" key={label}>
            <div className="between">
              {label}
              <span>
                {n}
                <Sep />
                {total ? Math.round((n / total) * 100) : 0}%
              </span>
            </div>
            <meter aria-label={label} value={n} max={total || 1} />
          </div>
        ))}
      </Card>
    </div>
  );
}
