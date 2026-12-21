"use client";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Button, Card } from "@archwayai/ui/ui";
import { useState, type ReactNode } from "react";
import { formatMinorUnitsMoney } from "../../money";
import { PageHeader } from "../../page-header";
import { Sep } from "../../sep";
import { duplicatePromo, type Json } from "../config/promo-builder";
import {
  applyStagedPromos,
  createEdit,
  promosOf,
  stagedEdit,
  stageEdit,
  unstageEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { WorkspaceLink } from "../workspace";
import { countdownSummary, targetingSummary, triggerLabel, type Placement } from "./describe";
import { editHref, Navigate } from "./navigate";
import { PromoEditor } from "./promo-editor";

export interface PromosWorkspaceProps {
  readonly source: "live" | "sample";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly initialEditKey?: string | undefined;
  readonly initialNew: boolean;
  /** The server's clock, so the first client render matches its markup. */
  readonly now: number;
}

const channelLabels = { email: "Email", sms: "SMS" };

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p>
      {label}
      <Sep />
      {children}
    </p>
  );
}

function PromoCard({
  promo,
  experiments,
  now,
  staged,
  actions,
}: {
  promo: Placement;
  experiments: ConvertProfile["experiments"];
  now: number;
  staged: boolean;
  actions: ReactNode;
}) {
  const experiment = experiments.find((item) => item.key === promo.experimentKey);
  const targeting = targetingSummary(promo);
  const bar = promo.kind === "promo_bar" ? promo : null;
  const overlay = promo.kind === "promo_overlay" ? promo : null;
  const more = bar ? bar.messages.length - 1 : 0;
  return (
    <Card className="panel">
      <h2>{bar ? bar.messages[0] : overlay?.heading}</h2>
      <p className="row muted">
        <span>{bar ? "Promo bar" : "Overlay"}</span>
        <Badge tone={promo.enabled ? "ok" : "neutral"}>
          {promo.enabled ? "Enabled" : "Disabled"}
        </Badge>
        {staged && <Badge tone="warn">Draft changes</Badge>}
      </p>
      {more > 0 && (
        <p className="muted">
          +{more} more {more === 1 ? "message" : "messages"}
        </p>
      )}
      {targeting && <Detail label="Targeting">{targeting}</Detail>}
      {bar?.freeShippingThresholdCents !== undefined && (
        <Detail label="Free shipping threshold">
          {formatMinorUnitsMoney(bar.freeShippingThresholdCents, bar.currencyCode ?? "USD")}
        </Detail>
      )}
      {bar?.completedMessage && <Detail label="When unlocked">{bar.completedMessage}</Detail>}
      {bar?.countdown && <Detail label="Countdown">{countdownSummary(bar.countdown, now)}</Detail>}
      {overlay?.leadCapture && (
        <Detail label="Lead capture">
          {overlay.leadCapture.channels.map((c) => channelLabels[c]).join(", ")}
        </Detail>
      )}
      {overlay && (
        <Detail label="Triggers">
          {overlay.triggers.map((trigger) => triggerLabel(trigger)).join(", ")}
        </Detail>
      )}
      {experiment && (
        <Detail label="Experiment">
          <code>{experiment.key}</code>
          <Sep />
          {experiment.status}
        </Detail>
      )}
      {actions}
      <details className="technical">
        <summary>Technical details</summary>
        <p>
          Key: <code>{promo.key}</code>
        </p>
      </details>
    </Card>
  );
}

export function PromosWorkspace({
  profile,
  initialEditKey,
  initialNew,
  now,
  ...loaded
}: PromosWorkspaceProps) {
  const { shopDomain } = profile.host;
  const workspace = useWorkspaceDraft({ ...loaded, profile, shopDomain }, true);
  const { baseline, draft, update } = workspace;
  const [target, setTarget] = useState<string | null>(null);

  const editing = initialEditKey !== undefined || initialNew;
  // This component outlives the editor, so a followed target would reopen it from the list.
  if (editing && target !== null) setTarget(null);

  if (editing)
    return (
      <PromoEditor
        key={initialEditKey ?? ""}
        editKey={initialNew ? undefined : initialEditKey}
        workspace={workspace}
        sample={loaded.source === "sample"}
        shopDomain={shopDomain}
        now={now}
      />
    );

  // Staged entries passed the same builders as saved ones, and the server validates every plan.
  const promos = promosOf(applyStagedPromos(baseline.profile, draft)) as unknown as Placement[];
  // Takes a staged entry as it was drafted. Merged with newer live values it could mix currencies.
  const duplicate = (promo: Json) => {
    const copy = duplicatePromo(
      promo,
      promos.map(({ key }) => key),
    );
    update((current) => stageEdit(current, baseline, createEdit(copy, null)));
    setTarget(editHref(String(copy["key"])));
  };

  return (
    <>
      {target && <Navigate href={target} />}
      <PageHeader title="Promos" sample={loaded.source === "sample"} shopDomain={shopDomain}>
        {loaded.source === "live" && <Badge>Version {baseline.version}</Badge>}
        <WorkspaceLink className="btn-primary" href="/promos?new=1">
          + New promo
        </WorkspaceLink>
      </PageHeader>
      <p className="muted">
        Manage storefront bars and overlays. Display follows your targeting and active tests.
      </p>
      {promos.length === 0 && <p>No promos configured for this workspace.</p>}
      <div className="columns">
        {promos.map((promo) => {
          const edit = stagedEdit(draft, promo.key);
          return (
            <PromoCard
              key={promo.key}
              promo={promo}
              experiments={profile.experiments}
              now={now}
              staged={edit !== undefined}
              actions={
                <div className="actions promo-actions">
                  <WorkspaceLink
                    className="btn-secondary"
                    href={editHref(promo.key)}
                    aria-label={`Edit ${promo.key}`}
                  >
                    Edit
                  </WorkspaceLink>
                  <Button
                    variant="secondary"
                    aria-label={`Duplicate ${promo.key}`}
                    disabled={!workspace.ready}
                    onClick={() => duplicate(edit?.entry ?? (promo as unknown as Json))}
                  >
                    Duplicate
                  </Button>
                  {edit && (
                    <Button
                      variant="secondary"
                      aria-label={`Remove draft of ${promo.key}`}
                      onClick={() => update((current) => unstageEdit(current, promo.key))}
                    >
                      Remove draft
                    </Button>
                  )}
                </div>
              }
            />
          );
        })}
      </div>
    </>
  );
}
