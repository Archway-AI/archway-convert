import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reconcileHook } from "../src/routes/config.ts";
import { createShadowLeadSender } from "../src/routes/promo-leads.ts";
import { parseRuntimeEnv } from "../src/runtime/env.ts";

const BASE_ENV = {
  DATABASE_URL: "postgresql://localhost/convert_test",
  CONVERT_SUBJECT_HASH_KEY: randomUUID(),
  CONVERT_PROVIDER_SECRET: randomUUID(),
  CONVERT_ADMIN_TOKEN: randomUUID(),
  CONVERT_ADMIN_TENANT_IDS: "all",
};

describe("Convert API shadow fence env, config reconcileHook, and promo-lead relay", () => {
  const sinkRequests: Array<{
    readonly pathname: string;
    readonly headers: Record<string, string | string[] | undefined>;
    readonly body: Record<string, unknown>;
  }> = [];
  let sinkServer: ReturnType<typeof createServer>;
  let sinkUrl = "";

  beforeAll(async () => {
    sinkServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      sinkRequests.push({
        pathname: url.pathname,
        headers: { ...req.headers },
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => sinkServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = sinkServer.address() as AddressInfo;
    sinkUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => sinkServer.close(() => resolve()));
  });

  it("parses CONVERT_SHADOW_MODE and CONVERT_SHADOW_SINK_URL fail-closed", () => {
    const off = parseRuntimeEnv(BASE_ENV);
    expect(off.shadowMode).toBe(false);
    expect(off.shadowSinkUrl).toBeUndefined();

    const on = parseRuntimeEnv({
      ...BASE_ENV,
      CONVERT_SHADOW_MODE: "1",
      CONVERT_SHADOW_SINK_URL: "http://127.0.0.1:9933///",
    });
    expect(on.shadowMode).toBe(true);
    expect(on.shadowSinkUrl).toBe("http://127.0.0.1:9933");

    expect(() => parseRuntimeEnv({ ...BASE_ENV, CONVERT_SHADOW_MODE: "yes" })).toThrow(
      /CONVERT_SHADOW_MODE/,
    );
    expect(() =>
      parseRuntimeEnv({
        ...BASE_ENV,
        CONVERT_SHADOW_MODE: "1",
        CONVERT_SHADOW_SINK_URL: "http://u:p@127.0.0.1:9933",
      }),
    ).toThrow(/CONVERT_SHADOW_SINK_URL/);
  });

  it("forces reconcileHook dryRun: true when shadowMode is enabled", async () => {
    const seen: boolean[] = [];
    const hook = reconcileHook(
      async (input) => {
        seen.push(input.dryRun);
        return { dryRun: input.dryRun };
      },
      { shadowMode: true },
    );
    await hook.beforeCommit?.(
      {
        tenantId: randomUUID(),
        version: 2,
        digest: "abc123",
        dryRun: false,
        noOp: false,
      } as never,
      { blocks: [] } as never,
    );
    expect(seen).toEqual([true]);
    expect(hook.functionSync()).toEqual({ dryRun: true });
  });

  it("fences promo-lead webhooks to /webhook/convert/promo-lead with 0 live outbound requests", async () => {
    sinkRequests.length = 0;
    const sender = createShadowLeadSender({ sinkUrl });
    const res = await sender({
      url: "https://esp.merchant.example/live-leads",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contract: "ARCHWAY_CONVERT_LEAD_V1",
        tenantId: randomUUID(),
        promoKey: "welcome_modal",
        lead: { email: "lead@example.org" },
      }),
    });
    expect(res).toEqual({ ok: true, status: 202 });
    const leadCalls = sinkRequests.filter((r) => r.pathname === "/webhook/convert/promo-lead");
    expect(leadCalls).toHaveLength(1);
    expect(leadCalls[0]!.body.intendedUrl).toBe("https://esp.merchant.example/live-leads");

    // Log-only mode (no sinkUrl) never logs lead email/phone PII.
    const logs: string[] = [];
    const logOnlySender = createShadowLeadSender({ log: (line) => logs.push(line) });
    const logRes = await logOnlySender({
      url: "https://esp.merchant.example/live-leads",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contract: "ARCHWAY_CONVERT_LEAD_V1",
        tenantId: randomUUID(),
        promoKey: "welcome_modal",
        lead: { email: "secret-lead@example.org", phone: "+15125550199" },
      }),
    });
    expect(logRes).toEqual({ ok: true, status: 202 });
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("secret-lead@example.org");
    expect(logs[0]).not.toContain("+15125550199");
  });
});
