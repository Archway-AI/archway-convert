"use client";

import { Badge, Disclosure } from "@archwayai/ui/ui";
import { useRef } from "react";
import { WINDOW_PRESETS } from "../window";
import { WorkspaceLink } from "./workspace";

export function DateWindow({ basePath, days }: { basePath: string; days: number }) {
  const details = useRef<HTMLDetailsElement>(null);
  const close = () => {
    if (details.current) details.current.open = false;
  };
  return (
    <Disclosure
      className="date-window-select"
      aria-label="Date range"
      ref={details}
      summary={
        WINDOW_PRESETS.some((preset) => preset === days) ? (
          `Last ${days} days`
        ) : (
          <Badge>Last {days} days</Badge>
        )
      }
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !details.current?.open) return;
        event.stopPropagation();
        close();
        details.current.querySelector("summary")?.focus();
      }}
    >
      <div className="date-window">
        {WINDOW_PRESETS.map((preset) => (
          <WorkspaceLink
            key={preset}
            href={
              preset === 30
                ? basePath
                : `${basePath}${basePath.includes("?") ? "&" : "?"}days=${preset}`
            }
            aria-label={`Last ${preset} days`}
            aria-current={preset === days ? "true" : undefined}
            onClick={close}
          >
            Last {preset} days
          </WorkspaceLink>
        ))}
      </div>
    </Disclosure>
  );
}
