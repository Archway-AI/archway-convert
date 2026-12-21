import { Badge, Card } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { WorkspaceLink } from "../workspace";
import { gatewayAuthorization } from "../../http";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { ReportError } from "../../report-error";
import { Sep } from "../../sep";

export const dynamic = "force-dynamic";

const surfaces = {
  checkout: "Checkout",
  thank_you: "Thank you",
  order_status: "Order status",
  cart: "Smart Cart",
  post_purchase: "Post-purchase",
};

export default async function Blocks() {
  const requestHeaders = hasLiveConfigSource() ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const workspace = await loadWorkspaceProfile(authorization, requestHeaders);
  if (workspace.source === "error") return <ReportError title="Blocks" error={workspace.error} />;
  const { profile } = workspace;

  return (
    <>
      <div className="between">
        <h1>Blocks</h1>
        <div className="row">
          {workspace.source === "preview" ? (
            <Badge>Preview data</Badge>
          ) : (
            <Badge>Version {workspace.version}</Badge>
          )}
        </div>
      </div>
      <p className="muted">Offer and content slots by surface</p>
      <div className="columns">
        {Object.entries(surfaces).map(([key, label]) => {
          const surfaceBlocks = profile.blocks.filter((b) => b.surface === key);
          return (
            <Card className="panel" key={key}>
              <div className="between">
                <h2>{label}</h2>
                {["checkout", "thank_you", "order_status"].includes(key) && (
                  <Badge tone="accent">
                    PCI-safe
                    <Sep />
                    Declarative
                  </Badge>
                )}
              </div>
              {surfaceBlocks.length === 0 && <p className="muted">No blocks configured.</p>}
              {surfaceBlocks.map((b) => (
                <div className="entry" key={b.key}>
                  <div className="between">
                    <code>{b.blockType}</code>
                    <Badge tone={b.enabled ? "ok" : "neutral"}>
                      {b.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </div>
                  <p className="muted slot">
                    <span>Slot</span> <code>{b.slot}</code>
                  </p>
                  {"heading" in b ? (
                    b.heading
                  ) : "title" in b ? (
                    b.title
                  ) : "steps" in b ? (
                    b.steps[0]?.heading
                  ) : "tiers" in b ? (
                    `${b.tiers.length} ${b.tiers.length === 1 ? "tier" : "tiers"}`
                  ) : "surveyKey" in b ? (
                    <WorkspaceLink href="/surveys">Attribution survey</WorkspaceLink>
                  ) : "label" in b && b.label ? (
                    b.label
                  ) : (
                    "No offer"
                  )}
                  {b.rulesetKey && (
                    <p>
                      <WorkspaceLink href="/rulesets">
                        Inspect ruleset
                        <Sep />
                        {b.rulesetKey}
                      </WorkspaceLink>
                    </p>
                  )}
                </div>
              ))}
            </Card>
          );
        })}
      </div>
    </>
  );
}
