"use client";
import { Workflow } from "lucide-react";
import { TableName } from "../table-name";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge } from "@archwayai/ui/ui";
import { useState, useSyncExternalStore } from "react";
import { PageHeader } from "../../page-header";
import { placementsByRuleset, readBlock } from "../blocks/describe";
import { str, type Json } from "../config/promo-builder";
import { duplicateRuleset } from "../config/ruleset-builder";
import { resolveRulesetCurrency } from "../config/ruleset-currency";
import {
  allStagedEdits,
  applyStagedDraft,
  blocksOf,
  createDomainEdit,
  landingPagesOf,
  rulesetsOf,
  stagedDomainEdit,
  stagedDomainEdits,
  stageDomainEdit,
  unstageDomainEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { EntryActions } from "../entry-editor";
import { readLandingPage } from "../landing-pages/describe";
import { RecordList } from "../record-list";
import { subscribeLocation } from "../workspace";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import { offerSummary, readRuleset, rulesetEditHref } from "./describe";
import { collectCatalogItems } from "./preview";
import { RulesetEditor } from "./ruleset-editor";
import Sandbox from "./sandbox";

export interface RulesetsWorkspaceProps {
  readonly source: "live" | "sample";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly initialEditKey?: string | undefined;
  readonly initialCheck?: boolean;
  readonly initialNew: boolean;
}

export function RulesetsWorkspace({
  profile,
  initialEditKey,
  initialNew,
  initialCheck = false,
  ...loaded
}: RulesetsWorkspaceProps) {
  const { shopDomain } = profile.host;
  const live = loaded.source === "live";
  const workspace = useWorkspaceDraft({ ...loaded, profile, shopDomain }, true);
  const { baseline, draft, update } = workspace;
  const [actionSlot, setActionSlot] = useState<HTMLDivElement | null>(null);
  const [target, setTarget] = useState<string | null>(null);

  const checkQuery = useSyncExternalStore(
    subscribeLocation,
    () =>
      new URLSearchParams(window.location.search).get("check") === "1" ||
      window.location.hash.startsWith("#ruleset-"),
    () => false,
  );
  const checking = initialCheck || checkQuery;
  const editing = initialEditKey !== undefined || initialNew;
  // This component outlives the editor, so a followed target would reopen it from the list.
  if (editing && target !== null) setTarget(null);

  if (editing)
    return (
      <RulesetEditor
        key={initialEditKey ?? ""}
        editKey={initialNew ? undefined : initialEditKey}
        workspace={workspace}
        sample={!live}
        shopDomain={shopDomain}
      />
    );

  const candidate = applyStagedDraft(baseline.profile, draft);
  const entries = rulesetsOf(candidate);
  const rulesets = entries.flatMap(
    (entry) =>
      readRuleset(entry, stagedDomainEdit(draft, "rulesets", str(entry["id"]))?.entry) ?? [],
  );
  const blocks = blocksOf(candidate).flatMap(
    (entry) => readBlock(entry, stagedDomainEdit(draft, "blocks", str(entry["key"]))?.entry) ?? [],
  );
  const landingPages = landingPagesOf(candidate).flatMap(
    (entry) =>
      readLandingPage(entry, stagedDomainEdit(draft, "landingPages", str(entry["key"]))?.entry) ??
      [],
  );
  // The live API only knows published settings, so its check never sees a draft.
  const published = {
    rulesets: rulesetsOf(baseline.profile).flatMap((entry) => readRuleset(entry) ?? []),
    blocks: blocksOf(baseline.profile).flatMap((entry) => readBlock(entry) ?? []),
    landingPages: landingPagesOf(baseline.profile).flatMap((entry) => readLandingPage(entry) ?? []),
  };
  const currency = resolveRulesetCurrency(candidate, undefined, !live);
  // Takes a staged entry as it was drafted, never merged with newer live rules.
  const duplicate = (entry: Json) => {
    const copy = duplicateRuleset(
      entry,
      entries.map(({ id }) => str(id)),
    );
    update((current) =>
      stageDomainEdit(current, "rulesets", baseline, createDomainEdit("rulesets", copy, null)),
    );
    setTarget(rulesetEditHref(str(copy["id"])));
  };

  const usage = placementsByRuleset(blocks, landingPages);
  if (!checking)
    return (
      <>
        {target && <Navigate href={target} />}
        <PageHeader title="Offer rules" sample={!live} shopDomain={shopDomain}>
          {rulesets.length > 0 && (
            <>
              <WorkspaceLink className="btn-secondary" href="/rulesets?check=1">
                Check an offer
              </WorkspaceLink>
              <WorkspaceLink className="btn-primary" href="/rulesets?new=1">
                New rule set
              </WorkspaceLink>
            </>
          )}
        </PageHeader>
        <RecordList
          label="Offer rules"
          searchNoun={(status) => (status === "off" ? "rules in the Off tab" : "offer rules")}
          searchHint={(status) =>
            status === "off"
              ? "Check the spelling, or switch to On."
              : "Check the spelling, or look in another tab."
          }
          search={(row) => row.name}
          filter={{
            label: "Used by",
            choices: [
              ["used", "Used in a placement"],
              ["unused", "Not used"],
            ],
            matches: (row, value) => Object.hasOwn(usage, row.id) === (value === "used"),
          }}
          empty={{
            icon: <Workflow />,
            title: "No offer rules yet",
            description: "Create a rule set to choose which products shoppers see.",
            actions: (
              <>
                <WorkspaceLink className="btn-primary" href="/rulesets?new=1">
                  New rule set
                </WorkspaceLink>
                <WorkspaceLink className="btn-secondary" href="/rulesets?check=1">
                  Check an offer
                </WorkspaceLink>
              </>
            ),
          }}
          rows={rulesets}
          choices={[
            ["on", "On"],
            ["off", "Off"],
          ]}
          category={(row) => (row.enabled ? "on" : "off")}
          rowId={(row) => row.id}
          rowLabel={(row) => row.name}
          columns={[
            {
              id: "name",
              width: "28%",
              label: "Rule set",
              phone: "primary",
              cell: (row) => (
                <WorkspaceLink href={rulesetEditHref(row.id)}>
                  <TableName name={row.name} linked />
                </WorkspaceLink>
              ),
              detail: (row) =>
                stagedDomainEdit(draft, "rulesets", row.id) ? (
                  <Badge tone="warn">Draft changes</Badge>
                ) : (
                  offerSummary(row)
                ),
            },
            {
              id: "rules",
              width: "8%",
              label: "Rules",
              align: "right",
              phone: "value",
              cell: (row) => row.rules.length,
            },
            {
              id: "usage",
              width: "26%",
              label: "Used by",
              phone: "secondary",
              cell: (row) =>
                Object.hasOwn(usage, row.id) ? (
                  <>
                    {usage[row.id]?.map(({ href, label, key }, index) => (
                      <WorkspaceLink key={href + key} href={href}>
                        {index ? ", " : ""}
                        {label}
                      </WorkspaceLink>
                    ))}
                  </>
                ) : (
                  "Not used"
                ),
            },
            {
              id: "changed",
              width: "11%",
              label: "Changed",
              cell: () => <span aria-label="Change date unavailable">-</span>,
            },
            {
              id: "status",
              label: "Status",
              phone: "state",
              cell: (row) => (
                <Badge tone={row.enabled ? "ok" : "idle"}>{row.enabled ? "On" : "Off"}</Badge>
              ),
            },
          ]}
          rowActions={({ id }) => {
            const edit = stagedDomainEdit(draft, "rulesets", id);
            const entry = edit?.entry ?? entries.find((item) => item["id"] === id)!;
            return (
              <EntryActions
                entryKey={id}
                href={rulesetEditHref(id)}
                ready={workspace.ready}
                staged={edit !== undefined}
                onDuplicate={() => duplicate(entry)}
                onRemoveDraft={() =>
                  update((current) => unstageDomainEdit(current, "rulesets", id))
                }
              />
            );
          }}
        />
        {rulesets.length > 0 && (
          <p className="muted">
            Rules run from top to bottom until a rule stops. A rule that shows no products can still
            clear earlier offers.
          </p>
        )}
      </>
    );
  return (
    <>
      <PageHeader
        title="Check an offer"
        back={{ href: "/rulesets", label: "Offer rules" }}
        sample={!live}
        shopDomain={shopDomain}
      >
        <div ref={setActionSlot} />
      </PageHeader>
      <Sandbox
        actionSlot={actionSlot}
        key={live ? loaded.tenantId : "preview"}
        rulesets={rulesets}
        usedBy={placementsByRuleset(blocks, landingPages)}
        tenantId={live ? loaded.tenantId : undefined}
        configDigest={live ? baseline.digest : undefined}
        isPreview={!live}
        currency={currency}
        liveCurrency={live ? resolveRulesetCurrency(baseline.profile) : currency}
        catalogItems={collectCatalogItems(
          live
            ? [published.rulesets, published.blocks, published.landingPages]
            : [rulesets, blocks, landingPages],
        )}
        liveRulesets={published.rulesets}
        liveBlocks={published.blocks}
        hasDrafts={allStagedEdits(draft).length > 0}
        stagedIds={new Set(stagedDomainEdits(draft, "rulesets").map(({ key }) => key))}
      />
    </>
  );
}
