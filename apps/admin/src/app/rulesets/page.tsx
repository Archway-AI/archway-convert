import { Badge } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { gatewayAuthorization } from "../../http";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { ReportError } from "../../report-error";
import { collectCatalogItems } from "./preview";
import Sandbox from "./sandbox";

export const dynamic = "force-dynamic";

export default async function Rulesets() {
  const requestHeaders = hasLiveConfigSource() ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const workspace = await loadWorkspaceProfile(authorization, requestHeaders);
  if (workspace.source === "error") return <ReportError title="Rulesets" error={workspace.error} />;

  return (
    <>
      <div className="between">
        <h1>Rulesets</h1>
        <div className="row">
          {workspace.source === "preview" ? (
            <Badge>Preview data</Badge>
          ) : (
            <Badge>Version {workspace.version}</Badge>
          )}
        </div>
      </div>
      <p className="muted">Rules run in priority order. The first eligible offer wins.</p>
      <Sandbox
        rulesets={workspace.profile.rulesets}
        catalogItems={collectCatalogItems([
          workspace.profile.rulesets,
          workspace.profile.blocks,
          workspace.profile.landingPages,
        ])}
      />
    </>
  );
}
