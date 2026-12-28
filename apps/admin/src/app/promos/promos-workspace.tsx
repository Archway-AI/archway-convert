"use client";
import { Tag } from "lucide-react";
import { TableName } from "../table-name";
import { Badge, Disclosure } from "@archwayai/ui/ui";
import { PromoPlacementSchema } from "@archwayai/convert-config/schema";
import type { ConvertProfile } from "@archwayai/convert-config";
import { useState, type ReactNode } from "react";
import { formatMinorUnitsMoney } from "../../money";
import { PageHeader } from "../../page-header";
import { Sep } from "../../sep";
import { shippingTitle, duplicatePromo, type Json } from "../config/promo-builder";
import {
  applyStagedPromos,
  createEdit,
  promosOf,
  stagedEdit,
  stageEdit,
  unstageEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { EntryActions } from "../entry-editor";
import { RecordList } from "../record-list";
import { WorkspaceLink } from "../workspace";
import { countdownSummary, targetingSummary, triggerLabel, type Placement } from "./describe";
import { mayLeave } from "../leave";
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
  readonly timeZone?: string | undefined;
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

function PromoDetails({
  promo,
  experiments,
  now,
  timeZone,
}: {
  timeZone: string;
  promo: Placement;
  experiments: ConvertProfile["experiments"];
  now: number;
}) {
  const experiment = experiments.find((item) => item.key === promo.experimentKey);
  const targeting = targetingSummary(promo);
  const bar = promo.kind === "promo_bar" ? promo : null;
  const overlay = promo.kind === "promo_overlay" ? promo : null;
  const more = bar ? bar.messages.length - 1 : 0;
  return (
    <div className="record-details">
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
      {bar?.countdown && (
        <Detail label="Countdown">{countdownSummary(bar.countdown, now, timeZone)}</Detail>
      )}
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
          {experiment.name}
          <Sep />
          {experiment.status}
        </Detail>
      )}
      <Disclosure className="technical" summary="Promo details">
        <p>
          Key: <code>{promo.key}</code>
        </p>
      </Disclosure>
    </div>
  );
}

export function PromosWorkspace({
  profile,
  initialEditKey,
  initialNew,
  now,
  timeZone = "UTC",
  ...loaded
}: PromosWorkspaceProps) {
  const { shopDomain } = profile.host;
  const workspace = useWorkspaceDraft({ ...loaded, profile, shopDomain }, true);
  const { baseline, draft, update } = workspace;
  const editorId = initialNew ? "new" : initialEditKey ? `edit:${initialEditKey}` : null;
  const [target, setTarget] = useState<{ href: string; from: string | null } | null>(null);
  if (target && editorId !== target.from) setTarget(null);

  // Staged entries passed the same builders as saved ones, and the server validates every plan.
  const promos = promosOf(applyStagedPromos(baseline.profile, draft)).flatMap((entry) => {
    const parsed = PromoPlacementSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  // Takes a staged entry as it was drafted. Merged with newer live values it could mix currencies.
  const duplicate = (promo: Json) => {
    if (!mayLeave()) return;
    const copy = duplicatePromo(
      promo,
      promos.map(({ key }) => key),
    );
    update((current) => stageEdit(current, baseline, createEdit(copy, null)));
    setTarget({ href: editHref(String(copy["key"])), from: editorId });
  };

  const list = (
    <>
      <RecordList
        label="Promos"
        choices={[
          ["on", "On"],
          ["off", "Off"],
        ]}
        category={(promo) => (promo.enabled ? "on" : "off")}
        empty={{
          icon: <Tag />,
          title: "No promos yet",
          description: "Create a bar or pop-up for your store.",
          actions: (
            <WorkspaceLink className="btn-primary" href="/promos?new=1">
              New promo
            </WorkspaceLink>
          ),
        }}
        rowId={(promo) => promo.key}
        rows={promos}
        columns={[
          {
            id: "promo",
            width: "23%",
            label: "Promo",
            phone: "primary",
            cell: (promo) => (
              <TableName
                name={
                  (promo.kind === "promo_bar"
                    ? promo.freeShippingThresholdCents !== undefined &&
                      promo.messages[0]?.includes("{remaining}")
                      ? shippingTitle(promo.freeShippingThresholdCents, promo.currencyCode ?? "USD")
                      : promo.messages[0]
                    : promo.heading) ?? promo.key
                }
              />
            ),
            detail: (promo) =>
              promo.kind === "promo_bar" ? "Bar at the top of every page" : "Pop-up",
          },
          {
            id: "kind",
            width: "14%",
            label: "Kind",
            phone: "secondary",
            cell: (promo) =>
              promo.kind === "promo_overlay"
                ? promo.leadCapture
                  ? "Lead capture"
                  : "Pop-up"
                : promo.freeShippingThresholdCents !== undefined
                  ? "Free shipping bar"
                  : promo.countdown
                    ? "Countdown"
                    : "Message",
          },
          {
            id: "targeting",
            width: "16%",
            label: "Who sees it",
            phone: "extra",
            cell: (promo) => targetingSummary(promo, true) ?? "Everyone",
          },
          {
            id: "ends",
            width: "24%",
            label: "Ends",
            phone: "extra",
            cell: (promo) =>
              promo.kind === "promo_bar" && promo.countdown
                ? promo.countdown.mode === "fixed" && Date.parse(promo.countdown.endsAtIso) > now
                  ? new Date(promo.countdown.endsAtIso).toLocaleDateString("en-GB", {
                      day: "numeric",
                      month: "short",
                      timeZone,
                    })
                  : countdownSummary(promo.countdown, now, timeZone)
                : "No end",
          },
          {
            id: "status",
            label: "Status",
            phone: "state",
            cell: (promo) => (
              <>
                <Badge tone={promo.enabled ? "ok" : "idle"}>{promo.enabled ? "On" : "Off"}</Badge>
                {stagedEdit(draft, promo.key) && <Badge tone="warn">Draft changes</Badge>}
              </>
            ),
          },
        ]}
        rowExpansion={(promo) => ({
          content: (
            <PromoDetails
              promo={promo}
              experiments={profile.experiments}
              now={now}
              timeZone={timeZone}
            />
          ),
        })}
        rowActions={(promo) => {
          const edit = stagedEdit(draft, promo.key);
          return (
            <EntryActions
              entryKey={promo.key}
              href={editHref(promo.key)}
              ready={workspace.ready}
              staged={edit !== undefined}
              onDuplicate={() => duplicate(edit?.entry ?? promo)}
              onRemoveDraft={() => update((current) => unstageEdit(current, promo.key))}
            />
          );
        }}
      />
      {promos.some((p) => p.kind === "promo_bar" && p.countdown?.mode === "fixed") && (
        <p className="muted">End dates in {timeZone}</p>
      )}
    </>
  );

  if (editorId) {
    return (
      <>
        {target && editorId === target.from && <Navigate href={target.href} />}
        <PromoEditor
          key={editorId}
          editKey={initialNew ? undefined : initialEditKey}
          workspace={workspace}
          sample={loaded.source === "sample"}
          shopDomain={shopDomain}
          now={now}
          list={list}
          timeZone={timeZone}
        />
      </>
    );
  }
  return (
    <>
      {target && target.from === null && <Navigate href={target.href} />}
      <PageHeader title="Promos" sample={loaded.source === "sample"} shopDomain={shopDomain}>
        {promos.length > 0 && (
          <WorkspaceLink className="btn-primary" href="/promos?new=1">
            New promo
          </WorkspaceLink>
        )}
      </PageHeader>
      {list}
    </>
  );
}
