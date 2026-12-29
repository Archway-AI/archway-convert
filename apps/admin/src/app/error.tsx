"use client";
import { Disclosure } from "@archwayai/ui/ui";
import { TriangleAlert } from "lucide-react";
import { EmptyState } from "@archwayai/ui/ui";
import { PageTitle, WorkspaceStateSync } from "./workspace";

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
      <PageTitle>Something went wrong</PageTitle>
      <div role="alert">
        <EmptyState
          icon={<TriangleAlert aria-hidden="true" />}
          title="Could not load this page"
          description="This page could not be displayed. Try again, or refresh the page if the problem continues."
          primaryLabel="Try again"
          onPrimary={() => retry()}
        />
      </div>
      {/* Never error.message: client exceptions can carry sensitive values. */}
      {digest !== null ? (
        <Disclosure className="technical" summary="For developers">
          <code>{digest}</code>
        </Disclosure>
      ) : null}
    </>
  );
}
