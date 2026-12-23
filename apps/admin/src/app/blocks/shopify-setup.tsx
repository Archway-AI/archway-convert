"use client";
import { Button, Card } from "@archwayai/ui/ui";
import { useState } from "react";
import { blockSurfaceLabel } from "../config/block-builder";
import type { Block } from "./describe";

/** Surfaces drawn by the "Archway Convert Checkout Blocks" Shopify extension. */
const EXTENSION_SURFACES: ReadonlySet<string> = new Set(["checkout", "thank_you", "order_status"]);

function CopyValue({ label, value }: { label: string; value: string }) {
  const [status, setStatus] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("Copied");
    } catch {
      // Shopify Admin's frame can refuse clipboard access.
      setStatus("Couldn't copy. Select the text and copy it.");
    }
  };
  return (
    <div className="between">
      <div>
        <div>{label}</div>
        <code>{value}</code>
        <div className="muted" role="status">
          {status}
        </div>
      </div>
      <Button variant="secondary" aria-label={`Copy ${label}`} onClick={() => void copy()}>
        Copy
      </Button>
    </div>
  );
}

/** The two values Shopify's checkout editor asks for. Pass saved blocks only: drafts do not show in a store. */
export function ShopifySetup({ tenantId, blocks }: { tenantId: string; blocks: readonly Block[] }) {
  const shown = blocks.filter(({ enabled, surface }) => enabled && EXTENSION_SURFACES.has(surface));
  if (shown.length === 0) return null;
  const slots = new Map(
    shown.map(({ surface, slot }) => [
      `${surface}:${slot}`,
      { label: `Placement slot for ${blockSurfaceLabel(surface)}`, slot },
    ]),
  );
  return (
    <Card className="panel" id="shopify-setup">
      <h2>Show these blocks in your store</h2>
      <ol>
        <li>In Shopify, open Settings, then Checkout, and choose Customize.</li>
        <li>Open the page you want and add the Archway Convert Checkout Blocks app block.</li>
        <li>Paste your workspace ID and the placement slot into the block, then save.</li>
      </ol>
      <CopyValue label="Archway workspace ID" value={tenantId} />
      {[...slots].map(([id, { label, slot }]) => (
        <CopyValue key={id} label={label} value={slot} />
      ))}
      <p className="muted">
        Add one app block for each placement slot. Blocks in the checkout steps need Shopify Plus.
        The thank-you and order status pages do not.
      </p>
    </Card>
  );
}
