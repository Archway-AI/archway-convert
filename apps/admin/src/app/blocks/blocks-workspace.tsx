"use client";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Card } from "@archwayai/ui/ui";
import { useState, type ReactNode } from "react";
import { PageHeader } from "../../page-header";
import { formatSlot } from "../../slots";
import { blockSurfaces, duplicateBlock } from "../config/block-builder";
import { str, type Json } from "../config/promo-builder";
import {
  applyStagedDraft,
  blocksOf,
  createEdit,
  stagedDomainEdit,
  stageDomainEdit,
  unstageDomainEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { EntryActions } from "../entry-editor";
import { OffersTabs } from "../offers-tabs";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import { BlockEditor } from "./block-editor";
import { blockEditHref, blockRulesetKeys, blockTitle, readBlock, type Block } from "./describe";
import { ShopifySetup } from "./shopify-setup";

export interface BlocksWorkspaceProps {
  readonly source: "live" | "sample";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly initialEditKey?: string | undefined;
  readonly initialNew: boolean;
}

const PCI_SAFE: ReadonlySet<string> = new Set(["checkout", "thank_you", "order_status"]);

function BlockEntry({
  block: b,
  rulesetNames,
  staged,
  actions,
}: {
  block: Block;
  rulesetNames: ReadonlyMap<string, string>;
  staged: boolean;
  actions: ReactNode;
}) {
  return (
    <div className="entry">
      <div className="between">
        <h3>
          {b.blockType === "survey_card" ? (
            <WorkspaceLink href="/surveys">{blockTitle(b)}</WorkspaceLink>
          ) : (
            blockTitle(b)
          )}
        </h3>
        <div className="row">
          <Badge tone={b.enabled ? "ok" : "neutral"}>{b.enabled ? "Enabled" : "Disabled"}</Badge>
          {staged && <Badge tone="warn">Draft changes</Badge>}
        </div>
      </div>
      <p>{formatSlot(b.slot)}</p>
      {b.blockType === "smart_cart_progress_bar" && (
        <p>
          {b.tiers.length} {b.tiers.length === 1 ? "tier" : "tiers"}
        </p>
      )}
      {blockRulesetKeys(b).map((rulesetKey) => (
        <p key={rulesetKey}>
          <WorkspaceLink href={`/rulesets#ruleset-${encodeURIComponent(rulesetKey)}`}>
            Ruleset: {rulesetNames.get(rulesetKey) || rulesetKey}
          </WorkspaceLink>
        </p>
      ))}
      {actions}
      <details className="technical">
        <summary>Technical details</summary>
        <p className="slot">
          <span>Type</span> <code>{b.blockType}</code>
        </p>
        <p className="slot">
          <span>Slot</span> <code>{b.slot}</code>
        </p>
        <p className="slot">
          <span>Key</span> <code>{b.key}</code>
        </p>
      </details>
    </div>
  );
}

export function BlocksWorkspace({
  profile,
  initialEditKey,
  initialNew,
  ...loaded
}: BlocksWorkspaceProps) {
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
      <BlockEditor
        key={initialEditKey ?? ""}
        editKey={initialNew ? undefined : initialEditKey}
        workspace={workspace}
        sample={!live}
        shopDomain={shopDomain}
      />
    );

  const entries = blocksOf(applyStagedDraft(baseline.profile, draft));
  const blocks = entries.flatMap((entry) => {
    const edit = stagedDomainEdit(draft, "blocks", str(entry["key"]));
    const block = readBlock(entry, edit?.entry);
    return block ? [{ entry, block, edit }] : [];
  });
  const saved = blocksOf(baseline.profile).flatMap((entry) => readBlock(entry) ?? []);
  const rulesetNames = new Map(profile.rulesets.map(({ id, name }) => [id, name]));
  // Takes a staged entry as it was drafted. Merged with newer live values it could mix currencies.
  const duplicate = (entry: Json) => {
    const copy = duplicateBlock(
      entry,
      entries.map(({ key }) => str(key)),
    );
    update((current) => stageDomainEdit(current, "blocks", baseline, createEdit(copy, null)));
    setTarget(blockEditHref(str(copy["key"])));
  };

  return (
    <>
      {target && <Navigate href={target} />}
      <PageHeader title="Blocks" sample={!live} shopDomain={shopDomain}>
        {live && <Badge>Version {baseline.version}</Badge>}
        <WorkspaceLink className="btn-primary" href="/blocks?new=1">
          + New block
        </WorkspaceLink>
      </PageHeader>
      <OffersTabs active="blocks" />
      <p className="muted">Where offers and content appear in your store.</p>
      {live && loaded.tenantId && <ShopifySetup tenantId={loaded.tenantId} blocks={saved} />}
      <div className="columns">
        {blockSurfaces.map(([surface, label]) => {
          const shown = blocks.filter(({ block }) => block.surface === surface);
          return (
            <Card className="panel" key={surface}>
              <div className="between">
                <h2>{label}</h2>
                {PCI_SAFE.has(surface) && <Badge tone="accent">PCI-safe</Badge>}
              </div>
              {shown.length === 0 && (
                <p className="muted">
                  No blocks on {label} yet.{" "}
                  <WorkspaceLink href="/blocks?new=1">Add a block</WorkspaceLink>
                </p>
              )}
              {shown.map(({ entry, block, edit }) => (
                <BlockEntry
                  key={block.key}
                  block={block}
                  rulesetNames={rulesetNames}
                  staged={edit !== undefined}
                  actions={
                    <EntryActions
                      entryKey={block.key}
                      href={blockEditHref(block.key)}
                      ready={workspace.ready}
                      staged={edit !== undefined}
                      onDuplicate={() => duplicate(edit?.entry ?? entry)}
                      onRemoveDraft={() =>
                        update((current) => unstageDomainEdit(current, "blocks", block.key))
                      }
                    />
                  }
                />
              ))}
            </Card>
          );
        })}
      </div>
    </>
  );
}
