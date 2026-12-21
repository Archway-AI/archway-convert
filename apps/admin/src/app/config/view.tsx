import { serializeCanonicalProfile } from "@archwayai/convert-config";
import { review, type ConfigAuditResult, type ConfigBaseline } from "../../plan";
import { PageHeader } from "../../page-header";
import { draftScope } from "../draft-scope";
import { PeerTabs } from "../peer-tabs";
import { WorkspaceStateSync } from "../workspace";
import { ConfigActivity } from "./activity";
import Editor, { type EditorView } from "./editor";

function ConfigTabs({ active }: { active: "review" | "activity" }) {
  return (
    <PeerTabs
      label="Configuration views"
      tabs={[
        { href: "/config", label: "Review and publish", active: active === "review" },
        { href: "/config?view=activity", label: "Activity", active: active === "activity" },
      ]}
    />
  );
}

/** The read-only history of publishes and promotions. */
export function ConfigActivityView({
  audit,
  shopDomain,
}: {
  audit: ConfigAuditResult;
  /** The verified store. Absent in preview or when the profile did not load. */
  shopDomain?: string | undefined;
}) {
  return (
    <>
      {audit.source === "error" ? (
        <>
          <WorkspaceStateSync state="unavailable" />
          <h1>Configuration</h1>
        </>
      ) : (
        <PageHeader
          title="Configuration"
          sample={audit.source === "preview"}
          shopDomain={shopDomain}
        />
      )}
      <ConfigTabs active="activity" />
      <ConfigActivity audit={audit} />
    </>
  );
}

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
        <ConfigTabs active="review" />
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
      <ConfigTabs active="review" />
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
