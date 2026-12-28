"use client";
import { TableName } from "../table-name";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Button } from "@archwayai/ui/ui";
import { useCallback, useState } from "react";
import { PageHeader } from "../../page-header";

import { duplicateBlock } from "../config/block-builder";
import { str, type Json } from "../config/promo-builder";
import {
  applyStagedDraft,
  blocksOf,
  createEdit,
  findSurvey,
  findExperiment,
  stagedDomainEdit,
  stageDomainEdit,
  unstageDomainEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { EntryActions } from "../entry-editor";
import { RecordList } from "../record-list";
import { blockTypeLabel } from "../config/block-builder";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import { BlockEditor } from "./block-editor";
import {
  blockEditHref,
  blockRulesetKeys,
  blockPlace,
  blockTitle,
  shortTitle,
  readBlock,
} from "./describe";
import { canSetUpShopify, ShopifySetup } from "./shopify-setup";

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
  const closeSetup = useCallback(() => setSetupOpen(false), []);
  const [setupOpen, setSetupOpen] = useState(false);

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

  const candidate = applyStagedDraft(baseline.profile, draft);
  const entries = blocksOf(candidate);
  const blocks = entries.flatMap((entry) => {
    const edit = stagedDomainEdit(draft, "blocks", str(entry["key"]));
    const block = readBlock(entry, edit?.entry);
    return block ? [{ entry, block, edit }] : [];
  });
  const choices = blocks.map(({ block }) => block);
  const byKey = new Map(blocks.map((row) => [row.block.key, row]));
  const copies = new Map<string, string>();
  for (const { block, edit } of blocks) {
    const source = block.key.match(/^(.+)-copy(?:-\d+)?$/)?.[1];
    if (edit?.mode === "create" && source && byKey.get(source)?.block.blockType === block.blockType)
      copies.set(block.key, source);
  }
  const placement = (surface: string) => (surface === "checkout" ? 0 : surface === "cart" ? 1 : 2);
  const ordered = blocks.toSorted(
    (a, b) => placement(a.block.surface) - placement(b.block.surface),
  );
  for (const [key, source] of copies) {
    const copy = byKey.get(key)!;
    ordered.splice(ordered.indexOf(copy), 1);
    ordered.splice(ordered.indexOf(byKey.get(source)!) + 1, 0, copy);
  }
  function listTitle(block: (typeof choices)[number]) {
    return block.blockType === "smart_cart_progress_bar"
      ? blockTitle(block, choices)
      : shortTitle(block);
  }
  function listKind(block: (typeof choices)[number]) {
    if (block.blockType === "post_purchase_funnel" && block.steps.length === 1)
      return "Offer after payment";
    if (block.blockType === "smart_cart_progress_bar") return "Progress bar";
    return blockTypeLabel(block.blockType);
  }
  function displayName(block: (typeof choices)[number]) {
    const source = byKey.get(copies.get(block.key) ?? "")?.block;
    const name = listTitle(block);
    return source && listTitle(source) === name ? name + " copy" : name;
  }
  const saved = blocksOf(baseline.profile).flatMap((entry) => readBlock(entry) ?? []);
  const rulesetNames = new Map(profile.rulesets.map(({ id, name }) => [id, name]));
  const setupTenant =
    live && profile.host.adapter === "shopify" && canSetUpShopify(saved)
      ? loaded.tenantId
      : undefined;
  if (setupTenant && setupOpen) {
    return (
      <>
        <PageHeader
          back={{ href: "/blocks", label: "Blocks" }}
          title="Show blocks in your store"
          sample={false}
          shopDomain={shopDomain}
          onBack={closeSetup}
        />
        <ShopifySetup tenantId={setupTenant} blocks={saved} />
      </>
    );
  }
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
        {setupTenant && (
          <Button variant="secondary" onClick={() => setSetupOpen(true)}>
            Show blocks in your store
          </Button>
        )}
        <WorkspaceLink className="btn-primary" href="/blocks?new=1">
          New block
        </WorkspaceLink>
      </PageHeader>
      <RecordList
        label="Blocks"
        searchNoun="blocks"
        searchHint="Check the spelling, or choose another placement."
        search={({ block }) =>
          [
            displayName(block),
            listKind(block),
            blockTitle(block, choices),
            blockPlace(block),
            blockTypeLabel(block.blockType),
          ].join(" ")
        }
        filter={{
          label: "Placement",
          choices: [...new Set(choices.map(blockPlace))].map((place) => [place, place]),
          matches: ({ block }, value) => blockPlace(block) === value,
        }}
        empty={{
          title: "No blocks yet",
          description: "Add a block to show offers, messages or surveys in your store.",
        }}
        choices={[
          ["checkout", "Checkout"],
          ["cart", "Cart"],
          ["after", "After purchase"],
        ]}
        rows={ordered}
        category={({ block }) =>
          block.surface === "checkout" || block.surface === "cart" ? block.surface : "after"
        }
        rowId={({ block }) => block.key}
        rowLabel={({ block }) => blockTitle(block, choices)}
        columns={[
          {
            id: "name",
            width: "27%",
            label: "Block",
            phone: "primary",
            cell: ({ block }) => (
              <WorkspaceLink href={blockEditHref(block.key)}>
                <TableName name={displayName(block)} linked />
              </WorkspaceLink>
            ),
            detail: ({ block, edit }) =>
              edit ? <Badge tone="warn">Draft changes</Badge> : listKind(block),
          },
          {
            id: "location",
            width: "22%",
            label: "Where",
            phone: "secondary",
            cell: ({ block }) => blockPlace(block),
          },
          {
            id: "shows",
            width: "21%",
            label: "Shows",
            phone: "value",
            cell: ({ block }) =>
              blockRulesetKeys(block).length ? (
                blockRulesetKeys(block).map((key) => (
                  <WorkspaceLink key={key} href={`/rulesets?edit=${encodeURIComponent(key)}`}>
                    {rulesetNames.get(key) || key}{" "}
                  </WorkspaceLink>
                ))
              ) : block.blockType === "survey_card" ? (
                <WorkspaceLink href="/surveys">
                  {str(findSurvey(candidate, block.surveyKey)?.["prompt"]) || "Survey"}
                </WorkspaceLink>
              ) : block.blockType === "control_holdout" && block.experimentKey ? (
                <WorkspaceLink href={`/experiments/${encodeURIComponent(block.experimentKey)}`}>
                  {str(findExperiment(candidate, block.experimentKey)?.["name"]) || "Experiment"}
                </WorkspaceLink>
              ) : block.blockType === "callout_banner" ? (
                "Text only"
              ) : block.blockType === "post_purchase_funnel" ? (
                block.steps.length + (block.steps.length === 1 ? " offer step" : " offer steps")
              ) : block.blockType === "smart_cart_progress_bar" ? (
                block.tiers.length + (block.tiers.length === 1 ? " tier" : " tiers")
              ) : (
                "-"
              ),
          },
          {
            id: "order",
            width: "6%",
            label: "Order",
            align: "right",
            cell: ({ block }) => block.displayOrder,
          },
          {
            id: "status",
            label: "Status",
            phone: "state",
            cell: ({ block }) => (
              <>
                <Badge tone={block.enabled ? "ok" : "idle"}>{block.enabled ? "On" : "Off"}</Badge>
              </>
            ),
          },
        ]}
        rowActions={({ entry, block, edit }) => (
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
        )}
      />
    </>
  );
}
