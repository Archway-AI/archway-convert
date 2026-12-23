import { serializeCanonicalProfile } from "@archwayai/convert-config";
import { review, type ConfigBaseline } from "../../plan";
import { PageTitle, WorkspaceStateSync } from "../workspace";
import { ConfigActivityView, ConfigReviewView, ConfigTabs } from "./config-views";
import type { EditorView } from "./editor";

export { ConfigActivityView };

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
        <PageTitle>Configuration</PageTitle>
        <ConfigTabs active="review" />
        <p className="warning" role="status">
          {baseline.notice}
        </p>
      </>
    );
  }
  return (
    <ConfigReviewView
      baseline={baseline}
      initialProfile={serializeCanonicalProfile(baseline.profile)}
      baselinePlan={review(baseline.profile, baseline.profile)}
      initialView={initialView}
    />
  );
}
