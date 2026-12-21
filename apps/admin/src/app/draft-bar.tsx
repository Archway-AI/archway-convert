"use client";
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { Button } from "@archwayai/ui/ui";
import { usePathname, useRouter } from "next/navigation";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { withEmbeddedQuery } from "../chrome";
import { Sep } from "../sep";
import { fetchBaseline, publishProfile, submitPlan } from "./config/model";
import { display, PlanChanges } from "./config/plan-changes";
import { isObject, str, type Json } from "./config/promo-builder";
import {
  applyStagedPromos,
  conflictId,
  findPromo,
  reconcileDraftWithBaseline,
  stagedEdits,
  useDraftStore,
  WHOLE_PROMO,
  withoutPublished,
  type Baseline,
  type ConflictChoice,
  type DraftWorkspace,
  type FieldConflict,
  type PromoDraft,
} from "./draft-store";
import { EmbeddedContext } from "./workspace";

export const countChanges = (count: number) => `${count} ${count === 1 ? "change" : "changes"}`;

type Phase =
  | { readonly step: "planning" }
  | {
      readonly step: "ready" | "applying";
      readonly plan: ProfileDiffPlan;
      readonly candidate: Json;
    }
  | {
      readonly step: "drift";
      readonly fresh: Baseline;
      readonly conflicts: readonly FieldConflict[];
      readonly choices: Readonly<Record<string, ConflictChoice>>;
    }
  | { readonly step: "error"; readonly message: string };

const fieldLabels: Readonly<Record<string, string>> = {
  [WHOLE_PROMO]: "Whole promo",
  enabled: "Enabled",
  messages: "Messages",
  completedMessage: "Completed message",
  freeShippingThresholdCents: "Free shipping threshold",
  countdown: "Countdown",
  heading: "Heading",
  triggers: "Triggers",
  leadCapture: "Lead capture",
};

function conflictValue({ field }: FieldConflict, value: unknown, currency: string) {
  if (field !== WHOLE_PROMO) return display(field, value, currency);
  if (!isObject(value)) return "Removed from the store";
  const [message] = Array.isArray(value["messages"]) ? value["messages"] : [];
  return str(value["heading"]) || str(message) || str(value["key"]);
}

function Conflict({
  conflict,
  currency,
  onChoose,
}: {
  conflict: FieldConflict;
  currency: string;
  onChoose: (choice: ConflictChoice) => void;
}) {
  const label = fieldLabels[conflict.field] ?? conflict.field;
  return (
    <div className="entry" role="group" aria-label={`${label} of ${conflict.key}`}>
      <h3>{label}</h3>
      <p>
        <code>{conflict.key}</code>
      </p>
      <dl className="conflict-values">
        <div>
          <dt>Live store value</dt>
          <dd>{conflictValue(conflict, conflict.liveValue, currency)}</dd>
        </div>
        <div>
          <dt>Your draft value</dt>
          <dd>{conflictValue(conflict, conflict.draftValue, currency)}</dd>
        </div>
      </dl>
      <div className="actions">
        <Button variant="secondary" onClick={() => onChoose("draft")}>
          Keep my edit
        </Button>
        <Button variant="secondary" onClick={() => onChoose("live")}>
          Keep live value
        </Button>
      </div>
    </div>
  );
}

const OUTAGE = "Unable to reach Convert. Your edits are still saved in this tab.";

/** Plans, applies and rebases the staged draft. Mounted only while the review is open. */
function ReviewDialog({
  workspace,
  draft,
  onClose,
  onDiscard,
  onPublished,
}: {
  workspace: DraftWorkspace;
  draft: PromoDraft;
  onClose: () => void;
  onDiscard: () => void;
  onPublished: (message: string) => void;
}) {
  const { advance } = useDraftStore();
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<Phase>({ step: "planning" });
  const { scope, tenantId, applyEnabled } = workspace;

  /** Runs one step at a time. A newer step or closing the dialog cancels the previous one. */
  async function run(step: (signal: AbortSignal) => Promise<Phase | null>) {
    request.current?.abort();
    const { signal } = (request.current = new AbortController());
    setPhase({ step: "planning" });
    const next = await step(signal).catch((): Phase => ({ step: "error", message: OUTAGE }));
    if (next && !signal.aborted) setPhase(next);
  }

  const plan = async (from: PromoDraft, baseline: Baseline, signal: AbortSignal) => {
    const candidate = applyStagedPromos(baseline.profile, from);
    const result = await submitPlan(JSON.stringify(candidate), signal, tenantId);
    return result.ok
      ? ({ step: "ready", plan: result.plan, candidate } as const)
      : ({ step: "error", message: result.message } as const);
  };

  /** Loads the latest baseline, then rebases the draft or asks about it. */
  const recover = async (from: PromoDraft, signal: AbortSignal): Promise<Phase | null> => {
    const result = await fetchBaseline(signal, tenantId);
    if (signal.aborted) return null;
    if (!result.ok) return { step: "error", message: result.message };
    const { version, digest, profile, source } = result.baseline;
    if ((source === "live") !== scope.startsWith("live:"))
      return { step: "error", message: "The active workspace changed. Refresh to continue." };
    const fresh = { version, digest, profile };
    if (version === from.baseVersion && digest === from.baseDigest) {
      advance(scope, fresh);
      return plan(from, fresh, signal);
    }
    const reconciled = reconcileDraftWithBaseline(from, fresh);
    return {
      step: "drift",
      fresh,
      conflicts: reconciled.status === "conflict" ? reconciled.conflicts : [],
      choices: {},
    };
  };

  const review = (from: PromoDraft, baseline: Baseline) =>
    run(async (signal) => {
      if (baseline.version !== from.baseVersion || baseline.digest !== from.baseDigest)
        return recover(from, signal);
      const next = await plan(from, baseline, signal);
      // The server plans against its current profile, so a different digest means the store moved.
      return next.step === "ready" && next.plan.currentDigest !== from.baseDigest
        ? recover(from, signal).then((phase) => phase ?? next)
        : next;
    });

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    // Closing before React removes the node returns focus to the button that opened it.
    return () => node?.close();
  }, []);
  // Opening starts the review. The actions below start every later step.
  useEffect(() => {
    void review(draft, workspace);
    return () => request.current?.abort();
  }, []);

  function reapply(fresh: Baseline, choices: Readonly<Record<string, ConflictChoice>>) {
    const result = reconcileDraftWithBaseline(draft, fresh, choices);
    if (result.status === "conflict") {
      setPhase({ step: "drift", fresh, conflicts: result.conflicts, choices });
      return;
    }
    if (!stagedEdits(result.draft).length) {
      advance(scope, fresh, () => null);
      onPublished(`Nothing left to publish. Version ${fresh.version} is current.`);
      return;
    }
    advance(scope, fresh, () => result.draft);
    void review(result.draft, fresh);
  }

  async function apply(ready: Extract<Phase, { step: "ready" | "applying" }>) {
    if (!applyEnabled || !ready.plan.hasChanges) return;
    setPhase({ ...ready, step: "applying" });
    const tracked = { version: draft.baseVersion, digest: draft.baseDigest };
    const { candidate } = ready;
    const { outcome, conflict } = await publishProfile(
      JSON.stringify(candidate),
      tracked,
      tenantId,
    );
    if (outcome.ok) {
      advance(scope, { ...outcome.tracked, profile: candidate }, (current) =>
        withoutPublished(current, candidate),
      );
      onPublished(outcome.message);
    } else if (conflict) void run((signal) => recover(draft, signal));
    else setPhase({ step: "error", message: outcome.message });
  }

  const count = stagedEdits(draft).length;
  const applying = phase.step === "applying";
  const reviewed = phase.step === "ready" || applying ? phase : null;
  const discard = (
    <Button variant="secondary" disabled={applying} onClick={onDiscard}>
      Discard draft
    </Button>
  );
  return (
    <dialog
      ref={dialog}
      className="review-dialog"
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!applying) onClose();
      }}
    >
      <div className="between">
        <h2 id={title}>Review and publish</h2>
        <Button variant="secondary" disabled={applying} onClick={onClose}>
          Close
        </Button>
      </div>
      <p className="muted">
        {workspace.shopDomain ?? "Sample workspace"}
        <Sep />
        Version {workspace.version}
      </p>
      <div role="status">
        {phase.step === "planning" && <p>Checking your changes...</p>}
        {applying && <p>Applying changes...</p>}
        {phase.step === "ready" && !phase.plan.hasChanges && (
          <p>Your draft already matches the store.</p>
        )}
        {phase.step === "drift" && (
          <p>
            {phase.conflicts.length
              ? `This store changed while you were editing (now at version ${phase.fresh.version}). Choose which value to keep for each setting changed in both places.`
              : `This store changed while you were editing (now at version ${phase.fresh.version}). Your edits do not conflict with the latest changes.`}
          </p>
        )}
      </div>
      {phase.step === "error" && (
        <p className="warning" role="alert">
          {phase.message}
        </p>
      )}
      {reviewed && (
        <>
          <PlanChanges changes={reviewed.plan.changes} draft={reviewed.candidate} />
          {!applyEnabled && (
            <p className="muted">
              {scope === "sample"
                ? "Apply is unavailable in preview. Connect the configuration API to publish."
                : "Apply is disabled in this environment."}
            </p>
          )}
          <details className="technical">
            <summary>Technical details</summary>
            <h3>Proposed SHA-256</h3>
            <code className="digest">{reviewed.plan.desiredDigest}</code>
          </details>
        </>
      )}
      {phase.step === "drift" &&
        phase.conflicts.map((conflict) => (
          <Conflict
            key={conflictId(conflict)}
            conflict={conflict}
            currency={str(findPromo(phase.fresh.profile, conflict.key)?.["currencyCode"]) || "USD"}
            onChoose={(choice) =>
              reapply(phase.fresh, { ...phase.choices, [conflictId(conflict)]: choice })
            }
          />
        ))}
      <div className="actions">
        {reviewed && (
          <Button
            variant="primary"
            disabled={applying || !applyEnabled || !reviewed.plan.hasChanges}
            onClick={() => void apply(reviewed)}
          >
            Apply {countChanges(count)}
          </Button>
        )}
        {phase.step === "drift" && !phase.conflicts.length && (
          <Button variant="primary" onClick={() => reapply(phase.fresh, phase.choices)}>
            Reapply my edits
          </Button>
        )}
        {phase.step === "error" && (
          <Button variant="primary" onClick={() => void run((signal) => recover(draft, signal))}>
            Try again
          </Button>
        )}
        {discard}
      </div>
    </dialog>
  );
}

function SaveBar({
  workspace,
  draft,
  notice,
  onNotice,
}: {
  workspace: DraftWorkspace;
  draft: PromoDraft | null;
  notice: string | null;
  onNotice: (message: string | null) => void;
}) {
  const { update } = useDraftStore();
  const { queryEmbedded } = useContext(EmbeddedContext);
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const count = stagedEdits(draft).length;

  function discard() {
    setOpen(false);
    update(workspace.scope, () => null);
    // An open editor may be showing a promo that only existed in the draft.
    router.push(withEmbeddedQuery(pathname, queryEmbedded));
  }

  return (
    <section className="save-bar" aria-label="Unsaved changes">
      <div role="status">
        {draft ? (
          <>
            <strong>
              {count} unsaved {count === 1 ? "change" : "changes"}
            </strong>
            {workspace.shopDomain && <span className="muted">{workspace.shopDomain}</span>}
            {workspace.version > draft.baseVersion && (
              <span className="muted">
                The store is now at version {workspace.version}. Review checks your edits against
                it.
              </span>
            )}
          </>
        ) : (
          notice
        )}
      </div>
      <div className="actions">
        {draft ? (
          <>
            <Button variant="secondary" onClick={discard}>
              Discard
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                onNotice(null);
                setOpen(true);
              }}
            >
              {"Review & publish"}
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={() => onNotice(null)}>
            Dismiss
          </Button>
        )}
      </div>
      {open && draft && (
        <ReviewDialog
          workspace={workspace}
          draft={draft}
          onClose={() => setOpen(false)}
          onDiscard={discard}
          onPublished={(message) => {
            setOpen(false);
            onNotice(message);
            router.refresh();
          }}
        />
      )}
    </section>
  );
}

/** The contextual save bar. Renders nothing until the page's own workspace has staged changes. */
export function DraftBar() {
  const { workspace, draft } = useDraftStore();
  const [notice, setNotice] = useState<{ scope: string; message: string } | null>(null);
  if (!workspace?.saveBar) return null;
  const { scope } = workspace;
  const message = notice?.scope === scope ? notice.message : null;
  if (!draft && !message) return null;
  return (
    <SaveBar
      key={scope}
      workspace={workspace}
      draft={draft}
      notice={message}
      onNotice={(next) => setNotice(next === null ? null : { scope, message: next })}
    />
  );
}
