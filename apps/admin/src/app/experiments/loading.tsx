"use client";

import { Card, DataTable, FilterChips } from "@archwayai/ui/ui";
import { PageHeader } from "../../page-header";
import { SlowRead } from "../workspace-loading";
import { WorkspaceLink } from "../workspace";

export default function LoadingExperiments() {
  return (
    <>
      <PageHeader title="Experiments" sample={false} pending>
        <WorkspaceLink className="btn-primary" href="/experiments?new=1">
          New experiment
        </WorkspaceLink>
      </PageHeader>
      <div className="collection" aria-busy="true">
        <SlowRead />
        <FilterChips
          label="Experiment status"
          options={[
            { value: "all", label: "All –" },
            { value: "running", label: "Running –" },
            { value: "draft", label: "Draft –" },
            { value: "concluded", label: "Finished –" },
          ]}
          inert
          value="all"
          onValueChange={() => {}}
        />
        <Card>
          <DataTable label="Experiments" rows={[]} rowId={() => ""} columns={[]} state="loading" />
        </Card>
      </div>
    </>
  );
}
