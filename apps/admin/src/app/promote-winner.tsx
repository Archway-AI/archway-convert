"use client";
import { useState } from "react";

export function PromoteWinner({
  experimentKey,
  winnerVariantKey,
}: {
  experimentKey: string;
  winnerVariantKey: string;
}) {
  const [state, setState] = useState<"idle" | "confirm" | "pending" | "failed" | "conflict">(
    "idle",
  );
  async function promote() {
    setState("pending");
    try {
      const response = await fetch("/api/experiments/promote-winner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ experimentKey, winnerVariantKey }),
      });
      if (response.ok) {
        window.location.reload();
        return;
      }
      setState(response.status === 409 ? "conflict" : "failed");
    } catch {
      setState("failed");
    }
  }
  return (
    <div>
      {state === "confirm" ? (
        <div>
          <button
            type="button"
            onClick={promote}
            aria-label={`Confirm promote winner ${winnerVariantKey} for ${experimentKey}`}
          >
            Confirm promote
          </button>{" "}
          <button type="button" onClick={() => setState("idle")}>
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={state === "pending" || state === "conflict"}
          onClick={() => setState("confirm")}
          aria-label={`Promote winner ${winnerVariantKey} for ${experimentKey}`}
        >
          {state === "pending" ? "Promoting…" : "Promote winner"}
        </button>
      )}
      {state === "failed" && <p role="alert">Promotion failed. Try again.</p>}
      {state === "conflict" && <p role="alert">The experiment changed. Refresh to review it.</p>}
    </div>
  );
}
