import type { ConvertProfile, ProfileDiffPlan } from "@archwayai/convert-config";
import type { ConfigAuditResult } from "../../plan";
import { PageHeader } from "../../page-header";
import { draftScope } from "../draft-scope";

import { PageTitle, WorkspaceStateSync } from "../workspace";
import { ConfigActivity } from "./activity";
import Editor, { type EditorView } from "./editor";

/** The read-only history of publishes and promotions. */
export function ConfigActivityView({
  audit,
  baseline,
  shopDomain,
}: {
  audit: ConfigAuditResult;
  baseline?: LoadedConfigBaseline;
  /** The verified store. Absent in preview or when the profile did not load. */
  shopDomain?: string | undefined;
}) {
  return (
    <>
      {audit.source === "error" ? (
        <>
          <WorkspaceStateSync state={audit.error === "unauthorized" ? "sign-in" : "unavailable"} />
          <PageTitle>Activity</PageTitle>
        </>
      ) : (
        <PageHeader title="Activity" sample={audit.source === "preview"} shopDomain={shopDomain} />
      )}

      <ConfigActivity audit={audit} {...(baseline ? { baseline } : {})} />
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
      {baseline.source === "sample" && baseline.notice && (
        <p className="warning">{baseline.notice}</p>
      )}
      {/* Keyed by store, so one store's local edits never carry over to another. */}
      <Editor
        key={
          draftScope({ source: baseline.source, tenantId, shopDomain }) +
          (initialView === "transfer" ? ":transfer" : "")
        }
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
        pageReview={initialView === "review"}
      />
    </>
  );
}
