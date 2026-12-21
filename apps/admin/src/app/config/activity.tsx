import { Badge } from "@archwayai/ui/ui";
import type { ConfigAuditEntry, ConfigAuditResult, ConfigAuditSummary } from "../../plan";
import { recoveryMessage } from "../../report-error";

// A fixed locale and time zone, so the server and the browser print the same text.
const utc = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});
/** ICU versions disagree on a narrow no-break space before AM and PM. */
const formatTime = (iso: string) => utc.format(new Date(iso)).replaceAll(" ", " ") + " UTC";

function describe(summary: ConfigAuditSummary): { title: string; detail?: string } {
  switch (summary.kind) {
    case "config_apply": {
      const counts = (["added", "updated", "removed"] as const)
        .filter((kind) => summary[kind] > 0)
        .map((kind) => `${summary[kind]} ${kind}`);
      return {
        title: "Published store settings",
        detail: counts.join(", ") || "No field changes",
      };
    }
    case "promote_winner":
      return {
        title: "Promoted experiment winner",
        detail: `Winner ${summary.winnerVariantKey} for ${summary.experimentKey}`,
      };
    case "redacted":
      return { title: "Redacted after store uninstall" };
    case "unknown":
      return { title: "Changed store settings" };
  }
}

function Entry({ entry }: { entry: ConfigAuditEntry }) {
  const { title, detail } = describe(entry.summary);
  return (
    <li className="entry">
      <div className="between">
        <h3>{title}</h3>
        {entry.summary.kind !== "redacted" && <Badge>{entry.actor}</Badge>}
      </div>
      <p>
        Version {entry.fromVersion} to version {entry.toVersion}
      </p>
      {detail && <p>{detail}</p>}
      <p className="muted">
        <time dateTime={entry.appliedAt}>{formatTime(entry.appliedAt)}</time>
      </p>
      <details className="technical">
        <summary>Technical details</summary>
        <p>
          Audit ID: <code>{entry.auditId}</code>
        </p>
        <p>
          SHA-256 digest: <code>{entry.profileDigest}</code>
        </p>
      </details>
    </li>
  );
}

export function ConfigActivity({ audit }: { audit: ConfigAuditResult }) {
  return (
    <section className="panel">
      <h2>Activity log</h2>
      {audit.source === "preview" && (
        <p>
          Activity log records live store publishes and winner promotions. Connect a live store to
          view history.
        </p>
      )}
      {audit.source === "error" && (
        <p className="warning" role="alert">
          {audit.error === "unsafe_audit_output"
            ? "Convert hid the activity log because an entry may contain private data."
            : recoveryMessage(audit.error, audit.status)}
        </p>
      )}
      {audit.source === "live" &&
        (audit.entries.length === 0 ? (
          <p>No published changes recorded yet.</p>
        ) : (
          <ol className="activity">
            {audit.entries.map((entry) => (
              <Entry key={entry.auditId} entry={entry} />
            ))}
          </ol>
        ))}
    </section>
  );
}
