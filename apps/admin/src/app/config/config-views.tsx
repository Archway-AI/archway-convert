import type { ConvertProfile, ProfileDiffPlan } from "@archwayai/convert-config";
import type { ConfigAuditResult } from "../../plan";
import { PageHeader } from "../../page-header";
import { draftScope } from "../draft-scope";
import { ShownStore } from "../draft-store";
import { PeerTabs } from "../peer-tabs";
import { PageTitle, WorkspaceStateSync } from "../workspace";
import { ConfigActivity } from "./activity";
import Editor, { type EditorView } from "./editor";

export function ConfigTabs({ active }: { active: "review" | "activity" }) {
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
  tenantId,
}: {
  audit: ConfigAuditResult;
  /** The verified store. Absent in preview or when the profile did not load. */
  shopDomain?: string | undefined;
  tenantId?: string | undefined;
}) {
  return (
    <>
      <ShownStore tenantId={tenantId} />
      {audit.source === "error" ? (
        <>
          <WorkspaceStateSync state="unavailable" />
          <PageTitle>Configuration</PageTitle>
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

export type LoadedConfigBaseline = {
  readonly source: "live" | "sample";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly notice?: string | undefined;
};

/**
 * The review and publish view for a loaded baseline. The canonical text and the baseline plan come from
 * the caller, so this module runs in the browser without the hashing and diffing code.
 */
export function ConfigReviewView({
  baseline,
  initialProfile,
  baselinePlan,
  initialView = "review",
}: {
  baseline: LoadedConfigBaseline;
  initialProfile: string;
  baselinePlan: ProfileDiffPlan;
  initialView?: EditorView;
}) {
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
        initialProfile={initialProfile}
        baselinePlan={baselinePlan}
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
