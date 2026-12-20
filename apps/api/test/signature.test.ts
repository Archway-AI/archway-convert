import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Secret } from "@archwayai/convert-host";
import { signPayload, verifySignature } from "../src/signature.ts";

const SECRET = new Secret("provider-secret-for-tests-0123456789");
const BODY = '{"tenantId":"x"}';
const NOW = new Date("2026-12-16T12:00:00.000Z");
const hex = (message: string): string =>
  createHmac("sha256", SECRET.reveal()).update(message).digest("hex");

describe("CHECKOUTBLOCKS1 request signatures", () => {
  it("signs v1=<hex> HMAC-SHA256 over the raw body, or timestamp.body when timestamped", () => {
    expect(signPayload(SECRET, BODY)).toBe(`v1=${hex(BODY)}`);
    expect(signPayload(SECRET, BODY, "1797422400")).toBe(`v1=${hex(`1797422400.${BODY}`)}`);
  });

  it("signs the exact raw bytes, so a byte string and its UTF-8 text verify alike", () => {
    const bytes = new TextEncoder().encode(BODY);
    expect(signPayload(SECRET, bytes, "1797422400")).toBe(signPayload(SECRET, BODY, "1797422400"));
  });

  it("requires a timestamp by default and accepts a bare signature only on explicit opt-out", () => {
    expect(
      verifySignature({ secret: SECRET, rawBody: BODY, signature: `v1=${hex(BODY)}`, now: NOW }),
    ).toEqual({ ok: false, reason: "missing_timestamp" });
    expect(
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        signature: `v1=${hex(BODY)}`,
        requireTimestamp: false,
        now: NOW,
      }),
    ).toEqual({ ok: true, version: "v1" });
  });

  it("accepts a valid signature under a fresh timestamp", () => {
    const ts = String(Math.floor(NOW.getTime() / 1000) - 60);
    expect(
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        signature: signPayload(SECRET, BODY, ts),
        timestamp: ts,
        now: NOW,
      }),
    ).toEqual({ ok: true, version: "v1" });
  });

  it("fails closed on missing, malformed, wrong, tampered, stale, or required-but-absent input", () => {
    const check = (
      partial: Partial<Parameters<typeof verifySignature>[0]>,
    ): ReturnType<typeof verifySignature> =>
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        signature: undefined,
        requireTimestamp: false,
        now: NOW,
        ...partial,
      });

    expect(check({})).toEqual({ ok: false, reason: "missing_signature" });
    expect(check({ signature: hex(BODY) })).toEqual({ ok: false, reason: "malformed_signature" });
    expect(check({ signature: "v1=zz" })).toEqual({ ok: false, reason: "malformed_signature" });
    expect(check({ signature: `v1=${hex(`${BODY} `)}` })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(
      check({ signature: signPayload(new Secret("other-secret-0123456789abcdef"), BODY) }),
    ).toEqual({ ok: false, reason: "invalid_signature" });

    const stale = String(Math.floor(NOW.getTime() / 1000) - 3600);
    expect(check({ signature: signPayload(SECRET, BODY, stale), timestamp: stale })).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(check({ signature: signPayload(SECRET, BODY, "soon"), timestamp: "soon" })).toEqual({
      ok: false,
      reason: "malformed_timestamp",
    });
    // A timestamp header that was not signed cannot be swapped in to pass the window.
    const fresh = String(Math.floor(NOW.getTime() / 1000));
    expect(check({ signature: `v1=${hex(BODY)}`, timestamp: fresh })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(check({ signature: `v1=${hex(BODY)}`, requireTimestamp: undefined })).toEqual({
      ok: false,
      reason: "missing_timestamp",
    });
    // A zero tolerance still accepts the current second and nothing older.
    const old = String(Math.floor(NOW.getTime() / 1000) - 1);
    expect(
      check({ signature: signPayload(SECRET, BODY, old), timestamp: old, toleranceSeconds: 0 }),
    ).toEqual({ ok: false, reason: "stale_timestamp" });
  });
});
