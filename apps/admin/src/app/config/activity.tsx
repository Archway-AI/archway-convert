"use client";
import { TableName } from "../table-name";
import { versionName } from "../experiments/describe";
import { Clock, TriangleAlert } from "lucide-react";
import { Badge, Disclosure, Input } from "@archwayai/ui/ui";
import { useState } from "react";
import { Card, DataTable, SidePanel, Button, EmptyState, Facts } from "@archwayai/ui/ui";
import { useWorkspaceDraft } from "../draft-store";
import type { LoadedConfigBaseline } from "./config-views";
import type { ConfigAuditEntry, ConfigAuditResult, ConfigAuditSummary } from "../../plan";
import { recoveryMessageWithRetry } from "../../report-error";
import { str } from "./promo-builder";

function activityClock(timeZone = "UTC") {
  const year = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric" });
  const current = year.format(new Date());
  const options = {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  } as const;
  const recent = new Intl.DateTimeFormat("en-GB", options);
  const past = new Intl.DateTimeFormat("en-GB", { ...options, year: "numeric" });
  return (iso: string) => {
    const date = new Date(iso);
    return (year.format(date) === current ? recent : past).format(date).replaceAll(" ", " ");
  };
}

function describe(summary: ConfigAuditSummary, name?: string): { title: string; detail?: string } {
  switch (summary.kind) {
    case "config_apply": {
      const counts = (["added", "updated", "removed"] as const)
        .filter((kind) => summary[kind] > 0)
        .map((kind) => `${summary[kind]} ${kind}`);
      return {
        title: "Changed store settings",
        detail: counts.join(", ") || "No field changes",
      };
    }
    case "promote_winner":
      return {
        title: "Promoted a winner",
        detail: [versionName(summary.winnerVariantKey), name].filter(Boolean).join(", "),
      };
    case "redacted":
      return { title: "Redacted after store uninstall" };
    case "unknown":
      return { title: "Changed store settings" };
  }
}

function Entry({
  entry,
  name,
  store,
  formatTime,
}: {
  entry: ConfigAuditEntry;
  name?: string | undefined;
  formatTime: (iso: string) => string;
  store?: string | undefined;
}) {
  const { title, detail } = describe(entry.summary, name);
  const [focused, setFocused] = useState(false);
  const digest = entry.profileDigest;
  return (
    <>
      <Facts
        className="activity-facts"
        items={[
          { label: "By", value: entry.summary.kind === "redacted" ? "-" : "Archway staff" },
          {
            label: "When",
            value: <time dateTime={entry.appliedAt}>{formatTime(entry.appliedAt)}</time>,
          },
          ...(store ? [{ label: "Store", value: store }] : []),
          { label: "Version", value: `${entry.fromVersion} to ${entry.toVersion}` },
        ]}
      />
      <span className="sr-only">{title}</span>
      {detail === "No field changes" ? (
        <Badge tone="idle">{detail}</Badge>
      ) : (
        detail && <p>{detail}</p>
      )}
      <Disclosure
        className="technical audit-fields"
        summary="For developers"
        open={!detail || detail === "No field changes" ? true : undefined}
      >
        <label>
          Audit ID
          <Input readOnly value={entry.auditId} />
        </label>
        <label>
          Profile digest
          <Input
            readOnly
            value={
              focused || digest.length <= 12 ? digest : digest.slice(0, 8) + "…" + digest.slice(-4)
            }
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
          />
        </label>
        {entry.summary.kind !== "redacted" && (
          <label>
            Actor
            <Input readOnly value={entry.actor} />
          </label>
        )}
        {entry.summary.kind === "promote_winner" && (
          <p>
            Experiment key: <code>{entry.summary.experimentKey}</code>
          </p>
        )}
        <label>
          UTC
          <Input readOnly value={new Date(entry.appliedAt).toISOString()} />
        </label>
      </Disclosure>
    </>
  );
}

function ActivityStore({ baseline }: { baseline: LoadedConfigBaseline }) {
  useWorkspaceDraft({ ...baseline, shopDomain: baseline.profile.host.shopDomain }, false);
  return null;
}
export function ConfigActivity({
  audit,
  baseline,
}: {
  audit: ConfigAuditResult;
  baseline?: LoadedConfigBaseline;
}) {
  const [id, set] = useState<string>();
  const formatTime = activityClock(audit.source === "live" ? audit.timeZone : undefined);
  const selected =
    audit.source === "live" ? audit.entries.find((row) => row.auditId === id) : undefined;
  const experimentName = (summary: ConfigAuditSummary) =>
    summary.kind === "promote_winner"
      ? str(baseline?.profile.experiments.find(({ key }) => key === summary.experimentKey)?.name)
      : undefined;
  return (
    <section className="collection activity-list">
      {baseline && <ActivityStore baseline={baseline} />}
      {audit.source === "preview" && (
        <EmptyState
          icon={<Clock />}
          title="No activity yet"
          description="Connect a live store to view publishes and winner promotions."
        />
      )}
      {audit.source === "error" && (
        <div className="panel publish-notice between" role="alert">
          <span className="row">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>
              <strong>Activity did not load.</strong>{" "}
              {audit.error === "unsafe_audit_output"
                ? "Convert hid the activity log because an entry may contain private data."
                : recoveryMessageWithRetry(audit.error, audit.status)}
            </span>
          </span>
          <Button variant="secondary" onClick={() => window.location.reload()}>
            Try again
          </Button>
        </div>
      )}
      {audit.source === "live" &&
        (audit.entries.length === 0 ? (
          <EmptyState
            icon={<Clock />}
            title="No activity yet"
            description="Published changes and promotions appear here."
          />
        ) : (
          <Card>
            <DataTable
              label="Activity log"
              rows={audit.entries}

              rowId={(row) => row.auditId}
              rowLabel={(row) => "version " + row.toVersion}
              onOpen={(row) => set(row.auditId)}
              {...(selected ? { currentId: selected.auditId } : {})}
              columns={[
                {
                  id: "what",
                  width: "44%",
                  label: "What happened",
                  phone: "primary",
                  cell: (row) => describe(row.summary).title,
                  detail: (row) => {
                    if (row.summary.kind === "config_apply") {
                      const changes = row.summary.added + row.summary.updated + row.summary.removed;
                      if (changes) return changes === 1 ? "1 change" : changes + " changes";
                    }
                    return describe(row.summary, experimentName(row.summary)).detail;
                  },
                },
                {
                  id: "actor",
                  width: "20%",
                  label: "By",
                  phone: "extra",
                  cell: (row) =>
                    row.summary.kind === "redacted" ? "-" : <TableName name="Archway staff" />,
                },
                {
                  id: "version",
                  width: "11%",
                  label: "Version",
                  phone: "value",
                  align: "right",
                  cell: (row) => row.toVersion,
                },
                {
                  id: "when",
                  label: "When",
                  phone: "state",
                  align: "right",
                  cell: (row) => <time dateTime={row.appliedAt}>{formatTime(row.appliedAt)}</time>,
                },
              ]}
            />
            <div className="aui-table__footer">
              {audit.entries.length} of {audit.entries.length}
            </div>
          </Card>
        ))}
      {selected && (
        <SidePanel
          title={"Version " + selected.toVersion}
          onClose={() => set(undefined)}
          footer={
            <Button variant="secondary" onClick={() => set(undefined)}>
              Close
            </Button>
          }
        >
          <Entry
            entry={selected}
            formatTime={formatTime}
            name={experimentName(selected.summary)}
            store={baseline?.profile.host.shopDomain}
          />
        </SidePanel>
      )}
    </section>
  );
}
