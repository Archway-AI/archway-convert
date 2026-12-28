"use client";

import { Card, DataTable, FilterChips, MetricStrip } from "@archwayai/ui/ui";
import { useEffect, useState } from "react";
import { RetryRead } from "./workspace";

const tables = {
  Overview: ["Experiment", "Where", "Visitors", "Lift", "95% range", "Status"],
  Experiments: ["Name", "Where", "Visitors", "Lift", "95% range", "Status"],
  "Offer rules": ["Rule set", "Rules", "Used by", "Changed", "Status"],
  Blocks: ["Block", "Where", "Shows", "Order", "Status"],
  Promos: ["Promo", "Kind", "Who sees it", "Countdown", "Status"],
  Surveys: ["Survey", "Where", "Shown", "Answers", "Response rate", "Status"],
  "Landing pages": ["Page", "Path", "Who it is for", "Offers", "Status"],
  Activity: ["What happened", "By", "Version", "When"],
  Publish: ["Change", "Before", "After"],
  Convert: ["Workspace"],
};

export function SlowRead() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(timer);
  }, []);
  return slow ? (
    <p className="slow-read row" role="status">
      Still loading. <RetryRead />
    </p>
  ) : null;
}

export function WorkspaceLoading({ title }: { title: keyof typeof tables }) {
  return (
    <div className="collection" aria-busy="true">
      <SlowRead />
      {title === "Overview" && (
        <MetricStrip
          label="Loading experiment performance"
          items={[
            "Active experiments",
            "Checkout completion lift",
            "Average order value lift",
            "Incremental revenue",
          ].map((label) => ({ label, value: "···" }))}
        />
      )}
      {title === "Blocks" && (
        <FilterChips
          inert
          label="Blocks filters"
          value="all"
          onValueChange={() => {}}
          options={[
            { value: "all", label: "All –" },
            { value: "checkout", label: "Checkout –" },
            { value: "cart", label: "Cart –" },
            { value: "after", label: "After purchase –" },
          ]}
        />
      )}
      <Card>
        <DataTable
          label={title === "Convert" ? "Workspace" : title}
          rows={[]}
          rowId={() => ""}
          columns={tables[title].map((label, index) => ({
            id: label,
            label,
            phone: index === 0 ? "primary" : index === 1 ? "secondary" : "extra",
            cell: () => null,
          }))}
          state="loading"
          {...(title === "Experiments" || title === "Blocks" ? {} : { loadingRows: 5 })}
        />
      </Card>
    </div>
  );
}
