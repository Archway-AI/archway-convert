"use client";
import { Badge, Button } from "@archwayai/ui/ui";
import { useId, useState, type ReactNode } from "react";

type Device = "desktop" | "mobile";
const views = [
  ["desktop", "Desktop"],
  ["mobile", "Mobile"],
  ["compare", "Compare devices"],
] as const;
const deviceLabels = { desktop: "Desktop preview", mobile: "Mobile preview" } as const;

/** A simulated shopper view in one or both device frames, drawn without the store's theme. */
export function DevicePreview({
  title,
  states,
  notice,
  nav,
  children,
}: {
  title: string;
  /** Controls that change what the simulated shopper has done. */
  states?: ReactNode;
  /** Why shoppers do not see this yet: a status badge and a sentence. */
  notice?: { readonly badge: string; readonly text: string } | undefined;
  nav: ReactNode;
  /** What the frames show, or null while the settings have a problem. */
  children: ReactNode;
}) {
  const id = useId();
  const [view, setView] = useState<(typeof views)[number][0]>("desktop");
  const devices: readonly Device[] = view === "compare" ? ["desktop", "mobile"] : [view];
  return (
    <section className="promo-preview" aria-labelledby={id}>
      <div className="between">
        <div>
          <h2 id={id}>{title}</h2>
          <p className="muted">Store theme fonts and colors may differ.</p>
        </div>
        <div className="row" role="group" aria-label="Preview device">
          {views.map(([value, label]) => (
            <Button
              key={value}
              variant="secondary"
              aria-pressed={view === value}
              onClick={() => setView(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {states && <div className="row preview-states">{states}</div>}
      {notice && (
        <p className="preview-suppressed">
          <Badge>{notice.badge}</Badge> <span className="muted">{notice.text}</span>
        </p>
      )}
      <div className="preview-canvas" data-view={view}>
        {devices.map((device) => (
          <div
            key={device}
            className="preview-frame"
            data-device={device}
            role="group"
            aria-label={deviceLabels[device]}
          >
            {nav}
            {children ?? (
              <p className="preview-suppressed muted">
                Fix the highlighted settings to see a preview.
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
