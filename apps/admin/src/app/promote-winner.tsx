"use client";
import { versionName } from "./experiments/describe";

import {
  Badge,
  Button,
  Card,
  Facts,
  type Fact,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from "@archwayai/ui/ui";
import { useRef, useState } from "react";
import { locationLabel } from "./experiments/describe";
import { adminFetch } from "./admin-fetch";

const CONFLICT =
  "The experiment or store settings changed. Reload results to review before promoting.";
const TENANT_MISMATCH = "The active store changed. Refresh to verify the store before promoting.";
const SELECT_STORE = "Select a store in Archway Console before promoting.";
const FAILED = "Promotion failed. Try again.";

type State =
  | { readonly status: "idle" | "confirm" | "pending" | "done" }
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
  summary,
  provenLift,
  onResult,
}: {
  experimentKey: string;
  winnerVariantKey: string;
  experimentName?: string | undefined;
  surface?: string | undefined;
  expectedTenantId?: string | undefined;
  expectedVersion?: number | undefined;
  expectedDigest?: string | undefined;
  summary?: readonly Fact[];
  provenLift: boolean;
  storeLabel?: string | undefined;
  onResult?: (notice: { message: string; tone: "ok" | "err"; refresh: boolean }) => void;
}) {
  const [state, setState] = useState<State>({ status: "idle" });
  const { status } = state;
  const sending = useRef(false);
  const subject = provenLift ? "winner" : "version";
  async function promote() {
    if (sending.current) return;
    sending.current = true;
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
        if (onResult) {
          setState({ status: "done" });
          onResult({
            message: `${experimentName || experimentKey} ended. ${versionName(winnerVariantKey)} is live.`,
            tone: "ok",
            refresh: true,
          });
        } else {
          window.location.reload();
        }
        return;
      }
      const body: { error?: unknown } | null = await response.json().catch(() => null);
      const failed = failure(response.status, body?.error);
      setState(failed);
      if ("message" in failed)
        onResult?.({ message: failed.message, tone: "err", refresh: failed.status === "stale" });
    } catch {
      setState({ status: "failed", message: FAILED });
      onResult?.({ message: FAILED, tone: "err", refresh: false });
    } finally {
      sending.current = false;
    }
  }
  return (
    <div>
      <Dialog
        open={status === "confirm" || status === "pending"}
        onOpenChange={(open) => {
          if (status !== "pending") setState({ status: open ? "confirm" : "idle" });
        }}
      >
        <DialogTrigger asChild>
          <Button
            variant="primary"
            disabled={status === "stale" || status === "done"}
            aria-label={`Promote ${subject} ${versionName(winnerVariantKey)} for ${experimentKey}`}
          >
            Promote {subject}
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogTitle className="promotion-title">
            Promote {versionName(winnerVariantKey).replace(/^Version /, "version ")} of{" "}
            {experimentName || experimentKey}?
          </DialogTitle>
          <DialogDescription>
            {!provenLift && "The results do not establish a positive conversion lift. "}
            This ends the test right away and publishes the {provenLift
              ? "winning"
              : "selected"}{" "}
            version to your store.
          </DialogDescription>
          <Card className="promotion-facts">
            <Facts
              items={[
                ...(summary ?? []),
                ...(storeLabel ? [{ label: "Store", value: storeLabel }] : []),
                ...(surface ? [{ label: "Location", value: locationLabel(surface) }] : []),
                ...(summary
                  ? [
                      {
                        label: "Checks",
                        value: (
                          <Badge tone="ok">
                            {provenLift ? "All checks passed" : "Eligible to promote"}
                          </Badge>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </Card>
          <DialogFooter>
            <Button
              variant="secondary"
              disabled={status === "pending"}
              onClick={() => setState({ status: "idle" })}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={status === "pending"}
              onClick={promote}
              aria-label={`Confirm promote ${subject} ${versionName(winnerVariantKey)} for ${experimentKey}`}
            >
              {status === "pending" ? "Promoting…" : "Confirm promote"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {!onResult && "message" in state && <p role="alert">{state.message}</p>}
    </div>
  );
}
