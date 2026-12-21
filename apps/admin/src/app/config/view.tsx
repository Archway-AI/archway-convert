import { serializeCanonicalProfile } from "@archwayai/convert-config";
import { review, type ConfigBaseline } from "../../plan";
import { PageHeader } from "../../page-header";
import { draftScope } from "../draft-scope";
import { WorkspaceStateSync } from "../workspace";
import Editor, { type EditorView } from "./editor";

export function ConfigView({
  baseline,
  initialView = "review",
}: {
  baseline: ConfigBaseline;
  initialView?: EditorView;
}) {
  if (baseline.source === "unavailable") {
    return (
      <>
        <WorkspaceStateSync state="unavailable" />
        <h1>Configuration</h1>
        <p className="warning" role="status">
          {baseline.notice}
        </p>
      </>
    );
  }
  const { shopDomain } = baseline.profile.host;
  const tenantId = baseline.source === "live" ? baseline.tenantId : undefined;
  return (
    <>
      <PageHeader
        title="Configuration"
        sample={baseline.source === "sample"}
        shopDomain={shopDomain}
      />
      <p>
        {baseline.source === "live"
          ? baseline.applyEnabled
            ? `Review and publish changes to version ${baseline.version} of your store settings. Never add passwords, API keys, or customer data.`
            : `Review version ${baseline.version} of your store settings. Publishing is turned off in this environment.`
          : "Try changes on the sample store settings. Publishing stays off in preview."}
      </p>
      {baseline.source === "sample" && baseline.notice && (
        <p className="warning">{baseline.notice}</p>
      )}
      {/* Keyed by store, so one store's local edits never carry over to another. */}
      <Editor
        key={draftScope({ source: baseline.source, tenantId, shopDomain })}
        tenantId={tenantId}
        initialProfile={serializeCanonicalProfile(baseline.profile)}
        baselinePlan={review(baseline.profile, baseline.profile)}
        currentVersion={baseline.version}
        currentDigest={baseline.digest}
        applyEnabled={baseline.applyEnabled}
        workspace={{
          source: baseline.source,
          version: baseline.version,
          digest: baseline.digest,
          profile: baseline.profile,
          applyEnabled: baseline.applyEnabled,
          tenantId,
          shopDomain,
        }}
        initialView={initialView}
      />
    </>
  );
}
