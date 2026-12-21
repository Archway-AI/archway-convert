import { Badge } from "@archwayai/ui/ui";
import { WINDOW_PRESETS } from "../window";
import { WorkspaceLink } from "./workspace";

/** Links that reload a live report for another date range. Preview data never changes with it. */
export function DateWindow({ basePath, days }: { basePath: string; days: number }) {
  return (
    <>
      <div className="date-window" role="group" aria-label="Date range">
        {WINDOW_PRESETS.map((preset) => (
          <WorkspaceLink
            key={preset}
            href={preset === 30 ? basePath : `${basePath}?days=${preset}`}
            aria-label={`Last ${preset} days`}
            aria-current={preset === days ? "true" : undefined}
          >
            {preset}d
          </WorkspaceLink>
        ))}
      </div>
      {!WINDOW_PRESETS.some((preset) => preset === days) && <Badge>Last {days} days</Badge>}
    </>
  );
}
