"use client";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Card } from "@archwayai/ui/ui";
import { useState } from "react";
import { PageHeader } from "../../page-header";
import { duplicateLandingPage } from "../config/landing-page-builder";
import { str, type Json } from "../config/promo-builder";
import {
  applyStagedDraft,
  createEdit,
  landingPagesOf,
  stagedDomainEdit,
  stageDomainEdit,
  unstageDomainEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { EntryActions } from "../entry-editor";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import { landingPageEditHref, readLandingPage } from "./describe";
import { LandingPage } from "./landing-page";
import { LandingPageEditor } from "./landing-page-editor";

export interface LandingPagesWorkspaceProps {
  readonly source: "live" | "sample";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly initialEditKey?: string | undefined;
  readonly initialNew: boolean;
}

export function LandingPagesWorkspace({
  profile,
  initialEditKey,
  initialNew,
  ...loaded
}: LandingPagesWorkspaceProps) {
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
      <LandingPageEditor
        key={initialEditKey ?? ""}
        editKey={initialNew ? undefined : initialEditKey}
        workspace={workspace}
        sample={!live}
        shopDomain={shopDomain}
      />
    );

  const entries = landingPagesOf(applyStagedDraft(baseline.profile, draft));
  const duplicate = (entry: Json) => {
    const copy = duplicateLandingPage(
      entry,
      entries.map(({ key }) => str(key)),
      entries.map(({ slug }) => str(slug)),
    );
    update((current) => stageDomainEdit(current, "landingPages", baseline, createEdit(copy, null)));
    setTarget(landingPageEditHref(str(copy["key"])));
  };

  return (
    <>
      {target && <Navigate href={target} />}
      <PageHeader title="Landing pages" sample={!live} shopDomain={shopDomain}>
        {live && <Badge>Version {baseline.version}</Badge>}
        <WorkspaceLink className="btn-primary" href="/landing-pages?new=1">
          + New landing page
        </WorkspaceLink>
      </PageHeader>
      <p className="muted">Shoppable pages with targeted offers.</p>
      {entries.length === 0 && (
        <Card className="panel">
          <h2>No landing pages yet</h2>
          <p>
            Create a landing page to pair a collection with targeted offers by campaign link or
            country.
          </p>
          <WorkspaceLink href="/landing-pages?new=1">Create a landing page</WorkspaceLink>
        </Card>
      )}
      {entries.map((entry) => {
        const key = str(entry["key"]);
        const edit = stagedDomainEdit(draft, "landingPages", key);
        const page = readLandingPage(entry, edit?.entry);
        return (
          page && (
            <LandingPage
              key={key}
              page={page}
              experiments={profile.experiments}
              domain={shopDomain ?? "example.com"}
              staged={edit !== undefined}
              actions={
                <EntryActions
                  entryKey={key}
                  href={landingPageEditHref(key)}
                  ready={workspace.ready}
                  staged={edit !== undefined}
                  onDuplicate={() => duplicate(edit?.entry ?? entry)}
                  onRemoveDraft={() =>
                    update((current) => unstageDomainEdit(current, "landingPages", key))
                  }
                />
              }
            />
          )
        );
      })}
    </>
  );
}
