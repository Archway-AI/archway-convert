"use client";
import { Button } from "@archwayai/ui/ui";
import { useState } from "react";
import { adminFetch } from "./admin-fetch";

const CONFLICT =
  "The experiment or store configuration changed. Refresh to review before promoting.";
const TENANT_MISMATCH = "The active store changed. Refresh to verify the store before promoting.";
const SELECT_STORE = "Select a store in Archway Console before promoting a winner.";
const FAILED = "Promotion failed. Try again.";

type State =
  | { readonly status: "idle" | "confirm" | "pending" }
  // A stale review cannot be retried without refreshing.
  | { readonly status: "failed" | "stale"; readonly message: string };

function failure(status: number, error: unknown): State {
  if (status === 409)
    return { status: "stale", message: error === "tenant_mismatch" ? TENANT_MISMATCH : CONFLICT };
  return {
    status: "failed",
    message: status === 403 && error === "store_selection_required" ? SELECT_STORE : FAILED,
  };
}

export function PromoteWinner({
  experimentKey,
  winnerVariantKey,
  experimentName,
  surface,
  expectedTenantId,
  expectedVersion,
  expectedDigest,
  storeLabel,
}: {
  experimentKey: string;
  winnerVariantKey: string;
  experimentName?: string | undefined;
  surface?: string | undefined;
  expectedTenantId?: string | undefined;
  expectedVersion?: number | undefined;
  expectedDigest?: string | undefined;
  storeLabel?: string | undefined;
}) {
  const [state, setState] = useState<State>({ status: "idle" });
  const { status } = state;
  async function promote() {
    setState({ status: "pending" });
    try {
      const response = await adminFetch("/api/experiments/promote-winner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          experimentKey,
          winnerVariantKey,
          expectedTenantId,
          expectedVersion,
          expectedDigest,
        }),
      });
      if (response.ok) {
        window.location.reload();
        return;
      }
      const body: { error?: unknown } | null = await response.json().catch(() => null);
      setState(failure(response.status, body?.error));
    } catch {
      setState({ status: "failed", message: FAILED });
    }
  }
  return (
    <div>
      {status === "confirm" ? (
        <div role="group" aria-label={`Promote ${winnerVariantKey}`}>
          <p>
            Promote <code>{winnerVariantKey}</code> as the winner of{" "}
            <strong>{experimentName || experimentKey}</strong>
          </p>
          {surface && <p>Location: {surface.replaceAll("_", " ")}</p>}
          {storeLabel && <p>Store: {storeLabel}</p>}
          <p>This ends the test right away and publishes the winning version to your store.</p>
          <div className="actions">
            <Button
              variant="primary"
              onClick={promote}
              aria-label={`Confirm promote winner ${winnerVariantKey} for ${experimentKey}`}
            >
              Confirm promote
            </Button>
            <Button variant="secondary" onClick={() => setState({ status: "idle" })}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="secondary"
          disabled={status === "pending" || status === "stale"}
          onClick={() => setState({ status: "confirm" })}
          aria-label={`Promote winner ${winnerVariantKey} for ${experimentKey}`}
        >
          {status === "pending" ? "Promoting…" : "Promote winner"}
        </Button>
      )}
      {"message" in state && <p role="alert">{state.message}</p>}
    </div>
  );
}
