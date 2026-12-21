import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Card } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { gatewayAuthorization } from "../../http";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { ReportError } from "../../report-error";
import { Sep } from "../../sep";

export const dynamic = "force-dynamic";

type Placement = NonNullable<ConvertProfile["promoPlacements"]>[number];
type Countdown = NonNullable<Extract<Placement, { kind: "promo_bar" }>["countdown"]>;

function cents(amount: number) {
  return `${amount} ${amount === 1 ? "cent" : "cents"}`;
}

function triggerLabel(trigger: Extract<Placement, { kind: "promo_overlay" }>["triggers"][number]) {
  switch (trigger.type) {
    case "exit_intent":
      return "Exit intent";
    case "scroll_percent":
      return `Scroll to ${trigger.minPercent}%`;
    case "dwell_seconds":
      return `Dwell for ${trigger.minSeconds} s`;
    case "cart_value": {
      const bounds = [];
      if (trigger.minCents !== undefined) bounds.push(`at least ${cents(trigger.minCents)}`);
      if (trigger.maxCents !== undefined) bounds.push(`at most ${cents(trigger.maxCents)}`);
      return `Cart value ${bounds.join(" and ")}`;
    }
  }
}

function countdownSummary(timer: Countdown, now: number) {
  if (timer.mode === "fixed") {
    const state = Date.parse(timer.endsAtIso) <= now ? "Ended" : "Active";
    return `Fixed (${state}), deadline ${timer.endsAtIso}`;
  }
  const { startedAtMs, durationSeconds } = timer;
  const duration = `Evergreen, ${durationSeconds} s`;
  if (startedAtMs === undefined) return `${duration} (start time unavailable)`;
  const state =
    now < startedAtMs
      ? "Scheduled"
      : now < startedAtMs + durationSeconds * 1000
        ? "Active"
        : "Ended";
  return `${duration} (${state})`;
}

export default async function Promos() {
  const requestHeaders = hasLiveConfigSource() ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const workspace = await loadWorkspaceProfile(authorization, requestHeaders);
  if (workspace.source === "error") return <ReportError title="Promos" error={workspace.error} />;
  const { promoPlacements = [], experiments } = workspace.profile;
  const now = Date.now();

  return (
    <>
      <div className="between">
        <h1>Promos</h1>
        <Badge>
          {workspace.source === "preview" ? "Preview data" : `Version ${workspace.version}`}
        </Badge>
      </div>
      <p className="muted">
        Saved settings and countdowns at page load. Storefront delivery depends on targeting,
        triggers and experiment assignments.
      </p>
      {promoPlacements.length === 0 && <p>No promos configured for this workspace.</p>}
      <div className="columns">
        {promoPlacements.map((promo) => {
          const experiment = experiments.find((item) => item.key === promo.experimentKey);
          return (
            <Card className="panel" key={promo.key}>
              <div className="between">
                <h2>{promo.kind === "promo_bar" ? "Smart Bar" : "Overlay"}</h2>
                <Badge tone={promo.enabled ? "ok" : "neutral"}>
                  {promo.enabled ? "Enabled" : "Disabled"}
                </Badge>
              </div>
              <p>
                <code>{promo.key}</code>
              </p>
              {promo.kind === "promo_bar" ? (
                <>
                  <p>
                    Messages
                    <Sep />
                    {promo.messages.length}
                  </p>
                  {promo.countdown && (
                    <p>
                      Countdown
                      <Sep />
                      {countdownSummary(promo.countdown, now)}
                    </p>
                  )}
                </>
              ) : (
                <p>
                  Triggers
                  <Sep />
                  {promo.triggers.map(triggerLabel).join(", ")}
                </p>
              )}
              {experiment && (
                <p>
                  Experiment
                  <Sep />
                  <code>{experiment.key}</code>
                  <Sep />
                  {experiment.status}
                </p>
              )}
            </Card>
          );
        })}
      </div>
    </>
  );
}
