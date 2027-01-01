import { serializeCanonicalProfile } from "@archwayai/convert-config";
import { review, type ConfigBaseline } from "../../plan";
import { recoveryMessage } from "../../report-error";
import { PageTitle, RetryRead, WorkspaceStateSync } from "../workspace";
import { ConfigActivityView, ConfigReviewView } from "./config-views";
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
        <WorkspaceStateSync state={baseline.error === "unauthorized" ? "sign-in" : "unavailable"} />
        <PageTitle>{initialView === "transfer" ? "Import and export" : "Publish"}</PageTitle>

        <p className="warning" role="status">
          {baseline.notice}{" "}
          {baseline.error !== "store_selection_required" &&
            recoveryMessage(baseline.error, baseline.status).replace(/ Try again\.$/, "")}{" "}
          <RetryRead />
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
