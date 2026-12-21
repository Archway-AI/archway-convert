"use client";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge } from "@archwayai/ui/ui";
import { useState } from "react";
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
import { OffersTabs } from "../offers-tabs";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import { readRuleset, rulesetEditHref } from "./describe";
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
  readonly initialNew: boolean;
}

export function RulesetsWorkspace({
  profile,
  initialEditKey,
  initialNew,
  ...loaded
}: RulesetsWorkspaceProps) {
  const { shopDomain } = profile.host;
  const live = loaded.source === "live";
  const workspace = useWorkspaceDraft({ ...loaded, profile, shopDomain }, true);
  const { baseline, draft, update } = workspace;
  const [target, setTarget] = useState<string | null>(null);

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

  return (
    <>
      {target && <Navigate href={target} />}
      <PageHeader title="Rulesets" sample={!live} shopDomain={shopDomain}>
        {live && <Badge>Version {baseline.version}</Badge>}
        <WorkspaceLink className="btn-primary" href="/rulesets?new=1">
          + New ruleset
        </WorkspaceLink>
      </PageHeader>
      <OffersTabs active="rulesets" />
      <p className="muted">
        Rules run in priority order until a matching rule stops evaluation. A no-products rule can
        still clear earlier offers.
      </p>
      <Sandbox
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
        renderActions={({ id }) => {
          const edit = stagedDomainEdit(draft, "rulesets", id);
          const entry = edit?.entry ?? entries.find((item) => item["id"] === id)!;
          return (
            <EntryActions
              entryKey={id}
              href={rulesetEditHref(id)}
              ready={workspace.ready}
              staged={edit !== undefined}
              onDuplicate={() => duplicate(entry)}
              onRemoveDraft={() => update((current) => unstageDomainEdit(current, "rulesets", id))}
            />
          );
        }}
      />
    </>
  );
}
