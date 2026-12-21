import { Badge, Card } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { WorkspaceLink } from "../workspace";
import { parseConsoleReturnUrl } from "../../chrome";
import { gatewayAuthorization } from "../../http";
import { PageHeader } from "../../page-header";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { ReportError } from "../../report-error";
import { Sep } from "../../sep";
import { formatSlot } from "../../slots";
import { blockRulesetKeys, blockTitle } from "./describe";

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
  if (workspace.source === "error")
    return (
      <ReportError
        title="Blocks"
        error={workspace.error}
        status={workspace.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  const { profile } = workspace;

  return (
    <>
      <PageHeader
        title="Blocks"
        sample={workspace.source === "preview"}
        shopDomain={workspace.profile.host.shopDomain}
      >
        {workspace.source === "live" && <Badge>Version {workspace.version}</Badge>}
      </PageHeader>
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
              {surfaceBlocks.length === 0 && (
                <p className="muted">
                  No blocks on {label} yet.{" "}
                  <WorkspaceLink href="/config">Open configuration</WorkspaceLink>
                </p>
              )}
              {surfaceBlocks.map((b) => (
                <div className="entry" key={b.key}>
                  <div className="between">
                    <h3>
                      {b.blockType === "survey_card" ? (
                        <WorkspaceLink href="/surveys">{blockTitle(b)}</WorkspaceLink>
                      ) : (
                        blockTitle(b)
                      )}
                    </h3>
                    <Badge tone={b.enabled ? "ok" : "neutral"}>
                      {b.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </div>
                  <p>{formatSlot(b.slot)}</p>
                  {b.blockType === "smart_cart_progress_bar" && (
                    <p>
                      {b.tiers.length} {b.tiers.length === 1 ? "tier" : "tiers"}
                    </p>
                  )}
                  {blockRulesetKeys(b).map((rulesetKey) => (
                    <p key={rulesetKey}>
                      <WorkspaceLink href={`/rulesets#ruleset-${encodeURIComponent(rulesetKey)}`}>
                        Inspect ruleset
                        <Sep />
                        {rulesetKey}
                      </WorkspaceLink>
                    </p>
                  ))}
                  <div className="muted block-meta">
                    <p className="slot">
                      <span>Type</span> <code>{b.blockType}</code>
                    </p>
                    <p className="slot">
                      <span>Slot</span> <code>{b.slot}</code>
                    </p>
                    <p className="slot">
                      <span>Key</span> <code>{b.key}</code>
                    </p>
                  </div>
                </div>
              ))}
            </Card>
          );
        })}
      </div>
    </>
  );
}
