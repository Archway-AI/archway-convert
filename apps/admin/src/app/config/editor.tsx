"use client";
import { Button } from "@archwayai/ui/ui";
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { useEffect, useState } from "react";
import { GuidedBuilders, readDraft } from "./guided-builders";
import { isLocked, submitApply, submitPlan, type EditorState } from "./model";
import { PlanChanges } from "./plan-changes";
import { Sep } from "../../sep";

export type EditorView = "review" | "source";

export default function Editor({
  initialProfile,
  baselinePlan,
  currentVersion,
  currentDigest,
  applyEnabled,
  initialView = "review",
}: {
  initialProfile: string;
  baselinePlan: ProfileDiffPlan;
  currentVersion: number;
  currentDigest: string;
  applyEnabled: boolean;
  initialView?: EditorView;
}) {
  const [text, setText] = useState(initialProfile);
  const [sourceOpen, setSourceOpen] = useState(initialView === "source");
  const [tracked, setTracked] = useState({ version: currentVersion, digest: currentDigest });
  const [state, setState] = useState<EditorState>({
    status: "valid",
    plan: baselinePlan,
    reviewed: true,
  });
  useEffect(() => {
    if (state.status !== "checking") return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(
      async () => {
        try {
          JSON.parse(text);
        } catch {
          setState({ status: "error", message: "Enter valid JSON." });
          return;
        }
        try {
          const result = await submitPlan(text, signal);
          if (signal.aborted) return;
          setState(
            result.ok
              ? { status: "valid", plan: result.plan, reviewed: state.mode === "plan" }
              : { status: "error", message: result.message },
          );
        } catch {
          if (!signal.aborted)
            setState({
              status: "error",
              message: "Validation unavailable. Select Validate to retry.",
            });
        }
      },
      state.mode === "live" ? 350 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, state]);

  const plan = state.status === "valid" && state.reviewed ? state.plan : null;
  const locked = isLocked(state);
  async function apply() {
    if (!applyEnabled || !plan?.hasChanges) return;
    setState({ status: "applying" });
    const outcome = await submitApply(text, tracked);
    if (outcome.ok) setTracked(outcome.tracked);
    setState({ status: outcome.ok ? "applied" : "error", message: outcome.message });
  }

  function edit(next: string, mode: "live" | "plan") {
    setText(next);
    setState({ status: "checking", mode });
  }

  function showSource(open: boolean) {
    setSourceOpen(open);
    const url = new URL(window.location.href);
    if ((url.searchParams.get("view") === "source") === open) return;
    if (open) url.searchParams.set("view", "source");
    else url.searchParams.delete("view");
    window.history.replaceState(null, "", url);
  }

  return (
    <>
      <section className="panel">
        <div className="between">
          <h2>Change plan</h2>
          <span className="muted">Version {tracked.version}</span>
        </div>
        <p role="status">
          {state.status === "checking" && "Checking profile…"}
          {state.status === "valid" &&
            (state.reviewed
              ? plan?.hasChanges
                ? "Review changes before applying."
                : "Valid profile. No changes."
              : "Valid profile. Run a dry-run plan to review changes.")}
          {(state.status === "error" || state.status === "applied") && state.message}
          {state.status === "applying" && "Applying changes…"}
        </p>
        {plan && (
          <>
            <p>
              {plan.summary.added} added
              <Sep />
              {plan.summary.updated} updated
              <Sep />
              {plan.summary.removed} removed
            </p>
            <PlanChanges changes={plan.changes} draft={plan.hasChanges ? readDraft(text) : null} />
          </>
        )}
        {!applyEnabled && (
          <p>Apply is unavailable in preview. Connect the configuration API to enable writes.</p>
        )}
        <div className="actions">
          <Button
            variant="primary"
            disabled={!applyEnabled || !plan?.hasChanges || locked}
            onClick={apply}
          >
            Apply
          </Button>
          {/* Dry-run plan lives in Source JSON, so a closed section still needs a way to review. */}
          {!sourceOpen && !plan && (state.status === "valid" || state.status === "error") && (
            <Button
              variant="secondary"
              onClick={() => setState({ status: "checking", mode: "plan" })}
            >
              Review changes
            </Button>
          )}
        </div>
        {plan && (
          <details>
            <summary>Technical details</summary>
            <h3>Proposed SHA-256</h3>
            <code className="digest">{plan.desiredDigest}</code>
          </details>
        )}
      </section>
      <GuidedBuilders
        profileText={text}
        locked={locked}
        onUpdateProfile={(next) => edit(next, "plan")}
      />
      <section className="panel">
        <h2>
          <label htmlFor="profile">convert-profile.json</label>
        </h2>
        <details open={sourceOpen} onToggle={(event) => showSource(event.currentTarget.open)}>
          <summary className="btn-secondary">
            {sourceOpen ? "Hide Source JSON" : "Source JSON"}
          </summary>
          <textarea
            id="profile"
            rows={19}
            spellCheck={false}
            wrap="off"
            readOnly={locked}
            value={text}
            onChange={(event) => edit(event.target.value, "live")}
          />
          <div className="actions">
            <Button
              variant="secondary"
              disabled={locked}
              onClick={() => setState({ status: "checking", mode: "validate" })}
            >
              Validate
            </Button>
            <Button
              variant="primary"
              disabled={locked}
              onClick={() => setState({ status: "checking", mode: "plan" })}
            >
              Dry-run plan
            </Button>
          </div>
        </details>
      </section>
    </>
  );
}
