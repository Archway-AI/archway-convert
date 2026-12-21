import { Badge } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { parseConsoleReturnUrl } from "../../chrome";
import { gatewayAuthorization } from "../../http";
import { PageHeader } from "../../page-header";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { ReportError } from "../../report-error";
import { placementsByRuleset } from "../blocks/describe";
import { OffersTabs } from "../offers-tabs";
import { collectCatalogItems } from "./preview";
import Sandbox from "./sandbox";

export const dynamic = "force-dynamic";

export default async function Rulesets() {
  const requestHeaders = hasLiveConfigSource() ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const workspace = await loadWorkspaceProfile(authorization, requestHeaders);
  if (workspace.source === "error")
    return (
      <ReportError
        title="Rulesets"
        error={workspace.error}
        status={workspace.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );

  return (
    <>
      <PageHeader
        title="Rulesets"
        sample={workspace.source === "preview"}
        shopDomain={workspace.profile.host.shopDomain}
      >
        {workspace.source === "live" && <Badge>Version {workspace.version}</Badge>}
      </PageHeader>
      <OffersTabs active="rulesets" />
      <p className="muted">Rules run in priority order. The first eligible offer wins.</p>
      <Sandbox
        key={workspace.source === "live" ? workspace.tenantId : "preview"}
        rulesets={workspace.profile.rulesets}
        usedBy={placementsByRuleset(workspace.profile.blocks, workspace.profile.landingPages)}
        blocks={workspace.profile.blocks}
        tenantId={workspace.source === "live" ? workspace.tenantId : undefined}
        configDigest={workspace.source === "live" ? workspace.digest : undefined}
        isPreview={workspace.source === "preview"}
        catalogItems={collectCatalogItems([
          workspace.profile.rulesets,
          workspace.profile.blocks,
          workspace.profile.landingPages,
        ])}
      />
    </>
  );
}
