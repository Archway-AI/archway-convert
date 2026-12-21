import { Badge, Card } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import { parseConsoleReturnUrl } from "../../chrome";
import { gatewayAuthorization } from "../../http";
import { PageHeader } from "../../page-header";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { ReportError } from "../../report-error";
import { WorkspaceLink } from "../workspace";
import { LandingPage } from "./landing-page";

export const dynamic = "force-dynamic";

export default async function Landing() {
  const requestHeaders = hasLiveConfigSource() ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const workspace = await loadWorkspaceProfile(authorization, requestHeaders);
  if (workspace.source === "error")
    return (
      <ReportError
        title="Landing pages"
        error={workspace.error}
        status={workspace.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  const { profile } = workspace;

  return (
    <>
      <PageHeader
        title="Landing pages"
        sample={workspace.source === "preview"}
        shopDomain={workspace.profile.host.shopDomain}
      >
        {workspace.source === "live" && <Badge>Version {workspace.version}</Badge>}
      </PageHeader>
      <p className="muted">Shoppable pages with targeted offers.</p>
      {profile.landingPages.length === 0 && (
        <Card className="panel">
          <h2>No landing pages yet</h2>
          <p>
            Create a landing page to pair a collection with targeted offers by campaign link or
            country.
          </p>
          <WorkspaceLink href="/config?view=source">Open Source JSON</WorkspaceLink>
        </Card>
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
