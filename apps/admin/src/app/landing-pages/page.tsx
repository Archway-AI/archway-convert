import { Badge } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { gatewayAuthorization } from "../../http";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { ReportError } from "../../report-error";
import { LandingPage } from "./landing-page";

export const dynamic = "force-dynamic";

export default async function Landing() {
  const authorization = hasLiveConfigSource() ? gatewayAuthorization(await headers()) : null;
  const workspace = await loadWorkspaceProfile(authorization);
  if (workspace.source === "error") return <ReportError title="Landing pages" />;
  const { profile } = workspace;

  return (
    <>
      <div className="between">
        <h1>Landing pages</h1>
        <div className="row">
          {workspace.source === "preview" ? (
            <Badge>Preview data</Badge>
          ) : (
            <Badge>Version {workspace.version}</Badge>
          )}
        </div>
      </div>
      <p className="muted">Shoppable collections and offer assignments</p>
      {profile.landingPages.length === 0 && (
        <p className="muted">No landing pages for this workspace.</p>
      )}
      {profile.landingPages.map((p) => (
        <LandingPage
          key={p.key}
          page={p}
          experiments={profile.experiments}
          domain={profile.host.shopDomain ?? "example.com"}
        />
      ))}
    </>
  );
}
