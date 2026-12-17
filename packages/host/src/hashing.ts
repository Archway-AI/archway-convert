import { createHmac } from "node:crypto";
import type { Secret } from "@archwayai/host-kit";

/**
 * Pseudonymous, tenant-scoped cart token digest. Domain-separated from the rules-engine bucket and
 * exposure hashes, so the raw cart token is never stored and no digest is reusable across purposes.
 */
export function hashCartToken(key: Secret, tenantId: string, cartToken: string): string {
  if (cartToken.length === 0 || cartToken.includes("\0")) {
    throw new Error("cartToken must be a non-empty string without null bytes");
  }
  return createHmac("sha256", key.reveal())
    .update(`cart_token\0${tenantId.toLowerCase()}\0${cartToken}`)
    .digest("hex");
}
