import { serializeCanonicalProfile } from "@archwayai/convert-config";
import { review, type ConfigBaseline } from "../../plan";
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
        <h1>Configuration</h1>
        <p className="warning" role="status">
          {baseline.notice}
        </p>
      </>
    );
  }
  return (
    <>
      <h1>Configuration</h1>
      <p>
        {baseline.source === "live"
          ? baseline.applyEnabled
            ? `Edit the live profile at version ${baseline.version} and review changes before applying.`
            : `Review the live profile at version ${baseline.version}. Apply is disabled in this environment.`
          : "Edit the sample profile and review changes. Apply stays off in preview."}{" "}
        Use references for secrets and omit personal data.
      </p>
      {baseline.source === "sample" && baseline.notice && (
        <p className="warning">{baseline.notice}</p>
      )}
      <Editor
        initialProfile={serializeCanonicalProfile(baseline.profile)}
        baselinePlan={review(baseline.profile, baseline.profile)}
        currentVersion={baseline.version}
        currentDigest={baseline.digest}
        applyEnabled={baseline.applyEnabled}
        initialView={initialView}
      />
    </>
  );
}
