"use client";
import { countryName } from "../countries";
import { FileText } from "lucide-react";
import { TableName } from "../table-name";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Card, DataTable, EmptyState } from "@archwayai/ui/ui";
import { Fragment, useState } from "react";
import { PageHeader } from "../../page-header";
import { Sep } from "../../sep";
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

  const rows = entries.flatMap((entry) => {
    const key = str(entry["key"]);
    const edit = stagedDomainEdit(draft, "landingPages", key);
    const page = readLandingPage(entry, edit?.entry);
    if (!page) return [];
    const experiment = profile.experiments.find((item) => item.key === page.experimentKey);
    return [{ entry, key, edit, page, experiment }];
  });
  const create = (
    <WorkspaceLink className="btn-primary" href="/landing-pages?new=1">
      New landing page
    </WorkspaceLink>
  );
  return (
    <>
      {target && <Navigate href={target} />}
      <PageHeader title="Landing pages" sample={!live} shopDomain={shopDomain}>
        {rows.length > 0 && create}
      </PageHeader>
      {!rows.length ? (
        <EmptyState
          className="convert-list-empty"
          icon={<FileText />}
          title="No landing pages yet"
          description="Create a page with offers for your store."
        >
          {create}
        </EmptyState>
      ) : (
        <div className="collection">
          <Card>
            <DataTable
              label="Landing pages"
              rows={rows}
              rowId={(row) => row.key}
              columns={[
                {
                  id: "page",
                  width: "28%",
                  label: "Page",
                  phone: "primary",
                  cell: (row) => <TableName name={row.page.title || row.page.slug} />,
                  detail: (row) =>
                    row.experiment ? `In the ${row.experiment.name} test` : "No test",
                },
                {
                  id: "path",
                  label: "Path",
                  phone: "secondary",
                  cell: (row) => <span className="landing-path">/pages/{row.page.slug}</span>,
                },
                {
                  id: "target",
                  width: "24%",
                  label: "Who it is for",
                  phone: "extra",
                  cell: ({ page }) => {
                    const targeting = [
                      ["Link from", page.targeting.utmSources],
                      ["Campaign link", page.targeting.utmCampaigns],
                      ["", page.targeting.countries?.map(countryName)],
                      ["Customer tags", page.targeting.customerTags],
                    ] as const;
                    const labels = targeting.flatMap(([label, values]) =>
                      values?.length
                        ? [label ? label + " “" + values.join("”, “") + "”" : values.join(", ")]
                        : [],
                    );
                    return labels.length ? (
                      <span>
                        {labels.map((value, index) => (
                          <Fragment key={value}>
                            {index > 0 && <Sep />}
                            {value}
                          </Fragment>
                        ))}
                      </span>
                    ) : (
                      "Everyone"
                    );
                  },
                },
                {
                  id: "offers",
                  width: "8%",
                  label: "Offers",
                  phone: "extra",
                  align: "right",
                  cell: (row) => row.page.offerBindings.length,
                },
                {
                  id: "status",
                  label: "Status",
                  phone: "state",
                  cell: ({ page, edit }) => (
                    <>
                      <Badge tone={page.enabled ? "ok" : "neutral"}>
                        {page.enabled ? "Live" : "Draft"}
                      </Badge>
                      {edit && <Badge tone="warn">Draft changes</Badge>}
                    </>
                  ),
                },
              ]}
              rowExpansion={({ page, edit }) => ({
                content: (
                  <LandingPage
                    page={page}
                    experiments={profile.experiments}
                    domain={shopDomain ?? "example.com"}
                    staged={edit !== undefined}
                  />
                ),
              })}
              rowActions={({ entry, key, edit }) => (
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
              )}
            />
          </Card>
        </div>
      )}
    </>
  );
}
