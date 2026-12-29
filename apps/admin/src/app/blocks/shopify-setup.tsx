"use client";
import {
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  DataTable,
  Disclosure,
} from "@archwayai/ui/ui";
import { formatSlot } from "../../slots";
import { useState } from "react";
import { blockSurfaceLabel } from "../config/block-builder";
import type { Block } from "./describe";

/** Surfaces drawn by the "Archway Convert Checkout Blocks" Shopify extension. */
const EXTENSION_SURFACES: ReadonlySet<string> = new Set(["checkout", "thank_you", "order_status"]);

const isPublishedPlacement = ({ enabled, surface }: Block) =>
  enabled && EXTENSION_SURFACES.has(surface);

export const canSetUpShopify = (blocks: readonly Block[]) => blocks.some(isPublishedPlacement);

function CopyValue({
  label,
  value,
  technical = false,
  checkout,
}: {
  label: string;
  value: string;
  technical?: boolean;
  checkout?: string | undefined;
}) {
  const [status, setStatus] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("Copied");
    } catch {
      // Shopify Admin's frame can refuse clipboard access.
      setStatus("Clipboard unavailable. Select the value and copy it.");
    }
  };
  return (
    <>
      {" "}
      <div className={technical ? "between" : "copy-field"}>
        {!technical && (
          <div>
            <label className="field">
              {label}
              <input readOnly value={value} onFocus={(e) => e.target.select()} />
            </label>
          </div>
        )}
        <div className="muted" role="status">
          {status === "Copied" ? <span className="sr-only">{status}</span> : status}
          {technical && status.startsWith("Clipboard") && (
            <>
              {" "}
              <code>{value}</code>
            </>
          )}
        </div>
        <Button variant="secondary" aria-label={`Copy ${label}`} onClick={() => void copy()}>
          {status === "Copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {status && checkout && (
        <label className="field">
          Checkout placement ID
          <input readOnly value={checkout} onFocus={(e) => e.target.select()} />
        </label>
      )}
    </>
  );
}

/** The two values Shopify's checkout editor asks for. Pass saved blocks only: drafts do not show in a store. */
export function ShopifySetup({ tenantId, blocks }: { tenantId: string; blocks: readonly Block[] }) {
  const shown = blocks.filter(isPublishedPlacement);
  if (shown.length === 0) return null;
  const slots = new Map(
    shown.map(({ surface, slot }) => [
      `${surface}:${slot}`,
      { page: blockSurfaceLabel(surface), slot },
    ]),
  );
  return (
    <section className="collection shopify-setup">
      <Card>
        <CardHeader>
          <CardTitle>In Shopify</CardTitle>
          <CardDescription>Add one app block for each placement.</CardDescription>
        </CardHeader>
        <ol className="setup-steps">
          <li>Open Settings, then Checkout, and choose Customize.</li>
          <li>Open the page you want and add the Archway Convert Checkout Blocks app block.</li>
          <li>Paste your workspace ID and the placement into the block, then save.</li>
        </ol>
        <Disclosure className="setup-ids" id="shopify-setup" summary="For developers">
          <CopyValue
            label="Archway workspace ID"
            value={tenantId}
            checkout={shown.find((row) => row.surface === "checkout")?.slot}
          />
        </Disclosure>
      </Card>
      <Card>
        <DataTable
          label="Published Shopify placements"
          rows={[...slots].map(([id, row]) => ({ id, ...row }))}
          rowId={(row) => row.id}
          columns={[
            { id: "page", label: "Page", phone: "primary", cell: (row) => row.page },
            {
              id: "slot",
              label: "Placement",
              phone: "secondary",
              cell: (row) =>
                row.slot === "thank_you_after_details"
                  ? "After order details"
                  : formatSlot(row.slot),
            },
          ]}
          rowActions={(row) => (
            <CopyValue label={`${row.page}, ${formatSlot(row.slot)}`} value={row.slot} technical />
          )}
        />
      </Card>
      <p className="muted">
        Blocks in the checkout steps need Shopify Plus. The thank-you and order status pages do not.
      </p>
    </section>
  );
}
