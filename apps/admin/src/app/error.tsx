"use client";
import { Button } from "@archwayai/ui/ui";
import { WorkspaceStateSync } from "./workspace";

export default function RouteError({
  error,
  reset,
  retry = reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
  /** Next's refresh-then-reset. A bare reset re-renders the same failed server payload. */
  retry?: () => void;
}) {
  const digest =
    typeof error.digest === "string" && error.digest.trim().length > 0 ? error.digest.trim() : null;
  return (
    <>
      <WorkspaceStateSync state="unavailable" />
      <h1>Something went wrong</h1>
      <div role="alert" className="warning">
        This page could not be displayed. Try again, or refresh the page if the problem continues.
      </div>
      <div className="actions">
        <Button variant="primary" onClick={() => retry()}>
          Try again
        </Button>
      </div>
      {/* Never error.message: client exceptions can carry sensitive values. */}
      {digest !== null ? (
        <details className="technical">
          <summary>View technical details</summary>
          <code>{digest}</code>
        </details>
      ) : null}
    </>
  );
}
