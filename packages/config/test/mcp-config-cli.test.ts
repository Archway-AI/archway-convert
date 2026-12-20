import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { parseAdminBaseUrl, redactSensitive, runConvertMcpHttpProxy } from "../src/config-cli.ts";
import {
  createConvertConfigMcpHandler,
  MAX_MCP_LINE_BYTES,
  runConvertConfigMcpStdio,
} from "../src/mcp.ts";

const INVALID = { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
const TENANT = "00000000-0000-4000-8000-000000000001";
const TOKEN = "admin-token-abcdef0123456789";

async function serve(input: Iterable<string | Buffer>, maxLineBytes?: number) {
  const lines: Array<Record<string, unknown>> = [];
  await runConvertConfigMcpStdio({
    actor: "test",
    allowedTenantIds: [TENANT],
    input: Readable.from(input),
    write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    maxLineBytes,
  });
  return lines;
}
const ping = (id: number) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`;

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { stdout: (c) => out.push(c), stderr: (c) => err.push(c) });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

describe("MCP JSON-RPC 2.0 envelope validation", () => {
  const handler = createConvertConfigMcpHandler({ actor: "test", allowedTenantIds: [TENANT] });

  it.each([
    ["an empty object", {}],
    ["a boolean id", { jsonrpc: "2.0", method: "ping", id: true }],
    ["an object id", { jsonrpc: "2.0", method: "ping", id: {} }],
    ["an array id", { jsonrpc: "2.0", method: "ping", id: [1] }],
    ["a NaN id", { jsonrpc: "2.0", method: "ping", id: Number.NaN }],
    ["an Infinity id", { jsonrpc: "2.0", method: "ping", id: Number.POSITIVE_INFINITY }],
    ["a null id", { jsonrpc: "2.0", method: "ping", id: null }],
    ["a missing jsonrpc", { method: "ping", id: 1 }],
    ["jsonrpc 1.0", { jsonrpc: "1.0", method: "ping", id: 1 }],
    ["an empty method", { jsonrpc: "2.0", method: "", id: 1 }],
    ["a numeric method", { jsonrpc: "2.0", method: 7, id: 1 }],
    ["a batch array", [{ jsonrpc: "2.0", method: "ping", id: 1 }]],
    ["null", null],
    ["a string", "ping"],
    ["a notification-shaped invalid envelope", { jsonrpc: "2.0" }],
  ])("answers %s with -32600 and id null", async (_label, message) => {
    expect(await handler.handle(message)).toEqual(INVALID);
  });

  it.each([
    ["a string id", "abc"],
    ["a numeric id", 7],
  ])("dispatches a request with %s", async (_label, id) => {
    expect(await handler.handle({ jsonrpc: "2.0", method: "ping", id })).toEqual({
      jsonrpc: "2.0",
      id,
      result: {},
    });
  });

  it.each([
    ["initialize with array params", "initialize", []],
    ["ping with scalar params", "ping", "x"],
    ["ping with null params", "ping", null],
  ])("answers %s with -32602 and the request id", async (_label, method, params) => {
    expect(await handler.handle({ jsonrpc: "2.0", id: 4, method, params })).toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32602, message: "params must be an object" },
    });
  });

  it.each([null, [], "x", 3])("answers tools/call with arguments %j with -32602", async (args) => {
    expect(
      await handler.handle({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "convert_config_validate", arguments: args },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 5,
      error: { code: -32602, message: "tool arguments must be an object" },
    });
  });

  it("returns nothing for a valid notification", async () => {
    expect(
      await handler.handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeNull();
  });
});

describe("MCP stdio transport", () => {
  it("rejects a line over 1 MiB with -32600 and keeps serving", async () => {
    const huge = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${"x".repeat(MAX_MCP_LINE_BYTES)}"}}`;
    // Fed in small chunks, so a naive reader would buffer the whole line before noticing.
    const chunks: string[] = [];
    for (let i = 0; i < huge.length; i += 64 * 1024) chunks.push(huge.slice(i, i + 64 * 1024));
    const responses = await serve([...chunks, "\n", ping(2)]);
    expect(responses).toEqual([
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "request line exceeds the maximum size" },
      },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });

  it("accepts a line of exactly the limit and splits lines across chunks", async () => {
    const line = ping(1).trimEnd();
    const responses = await serve(
      [line.slice(0, 5), `${line.slice(5)}\n${ping(2).slice(0, 3)}`, ping(2).slice(3)],
      Buffer.byteLength(line),
    );
    expect(responses.map((r) => r["id"])).toEqual([1, 2]);
    const crlf = await serve([`${line}\r\n`, Buffer.from(ping(2).replace("\n", "\r\n"))]);
    expect(crlf.map((r) => r["id"])).toEqual([1, 2]);
    expect(await serve([`${line}x\n`, ping(3)], Buffer.byteLength(line))).toEqual([
      expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32600 }) }),
      { jsonrpc: "2.0", id: 3, result: {} },
    ]);
  });

  it("answers {} and parse errors instead of swallowing them", async () => {
    expect(await serve(["{}\n", "{nope\n"])).toEqual([
      INVALID,
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
    ]);
  });
});

describe("config CLI --url safety", () => {
  const previous = process.env["CONVERT_ADMIN_TOKEN"];
  let server: Server | undefined;
  afterEach(async () => {
    if (previous === undefined) delete process.env["CONVERT_ADMIN_TOKEN"];
    else process.env["CONVERT_ADMIN_TOKEN"] = previous;
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = undefined;
  });

  it.each([
    ["https://admin.example.com/", "https://admin.example.com"],
    ["https://admin.example.com/base//", "https://admin.example.com/base"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080"],
    ["http://localhost:8080/", "http://localhost:8080"],
    ["http://[::1]:8080", "http://[::1]:8080"],
  ])("accepts %s", (raw, expected) => {
    expect(parseAdminBaseUrl(raw)).toBe(expected);
  });

  it.each([
    "http://admin.example.com",
    "http://127.0.0.2",
    "http://localhost.example.com",
    "ftp://admin.example.com",
    "file:///etc/passwd",
    "https://user:hunter2-password@admin.example.com",
    "https://user@admin.example.com",
    "https://admin.example.com/?token=x",
    "https://admin.example.com/#frag",
    "not a url",
  ])("rejects --url %s without echoing it", async (url) => {
    process.env["CONVERT_ADMIN_TOKEN"] = TOKEN;
    const run = await cli("config", "export", "--url", url, "--tenant-id", TENANT);
    expect(run.code).toBe(1);
    expect(JSON.parse(run.stderr)).toMatchObject({
      error: "cli_error",
      message: expect.stringMatching(/^--url /),
    });
    expect(run.stderr).not.toContain("hunter2-password");
    expect(run.stderr).not.toContain(TOKEN);
  });

  it("redacts the bearer token a failing server echoes back", async () => {
    server = createServer((req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: "unauthorized",
          echoed: req.headers.authorization,
          raw: TOKEN,
          link: "https://u:p4ss@internal.example.com/x",
        }),
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    process.env["CONVERT_ADMIN_TOKEN"] = TOKEN;
    const run = await cli(
      "config",
      "export",
      "--url",
      `http://127.0.0.1:${port}`,
      "--tenant-id",
      TENANT,
    );
    expect(run.code).toBe(1);
    expect(JSON.parse(run.stderr)).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    expect(run.stderr).not.toContain(TOKEN);
    expect(run.stderr).not.toContain("p4ss");
  });

  it("redacts the bearer token a successful (200) server response echoes back", async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          config: { echoed: req.headers.authorization, raw: TOKEN, [TOKEN]: "as-key" },
          note: `token=${TOKEN} link=https://u:p4ss@internal.example.com/x`,
        }),
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    process.env["CONVERT_ADMIN_TOKEN"] = TOKEN;
    const run = await cli(
      "config",
      "export",
      "--url",
      `http://127.0.0.1:${port}`,
      "--tenant-id",
      TENANT,
    );
    expect(run.code).toBe(0);
    expect(run.stdout).not.toContain(TOKEN);
    expect(run.stdout).not.toContain("p4ss");
    expect(JSON.parse(run.stdout)).toMatchObject({
      config: { echoed: "Bearer [REDACTED]", raw: "[REDACTED]", "[REDACTED]": "as-key" },
    });
  });

  describe("numeric response bodies with a numeric admin token", () => {
    const NUMERIC_TOKEN = "7481936250849172";
    const cases: Array<[string, string, unknown]> = [
      ["a bare JSON number", NUMERIC_TOKEN, "[REDACTED]"],
      ["a nested numeric value", `{"val": ${NUMERIC_TOKEN}}`, { val: "[REDACTED]" }],
      ["a scientific-notation number", "7.481936250849172e15", "[REDACTED]"],
      ["a unicode-escaped string", '"\\u0037481936250849172"', "[REDACTED]"],
      [
        "a mixed array",
        `[42, ${NUMERIC_TOKEN}, 7.481936250849172e15, "\\u0037481936250849172", 1.5e3]`,
        [42, "[REDACTED]", "[REDACTED]", "[REDACTED]", 1500],
      ],
      ["a number beyond double precision", '{"val": 74819362508491729999}', { val: "[REDACTED]" }],
      ["a non-JSON text body", `oops ${NUMERIC_TOKEN}`, "oops [REDACTED]"],
      ["unrelated numbers", "[42, 1500, -2.75]", [42, 1500, -2.75]],
    ];

    async function runAgainst(status: number, body: string) {
      server = createServer((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      process.env["CONVERT_ADMIN_TOKEN"] = NUMERIC_TOKEN;
      return cli("config", "export", "--url", `http://127.0.0.1:${port}`, "--tenant-id", TENANT);
    }

    function expectNoLeak(output: string) {
      expect(output).not.toContain(NUMERIC_TOKEN);
      expect(output).not.toContain("7.481936250849172");
      expect(output).not.toContain("\\u003");
    }

    it.each(cases)("redacts %s from an HTTP 200 response", async (_label, body, expected) => {
      const run = await runAgainst(200, body);
      expect(run.code).toBe(0);
      expect(run.stderr).toBe("");
      expect(JSON.parse(run.stdout)).toEqual(expected);
      expectNoLeak(run.stdout);
    });

    it.each(cases)("redacts %s from an HTTP 400 response", async (_label, body, expected) => {
      const run = await runAgainst(400, body);
      expect(run.code).toBe(1);
      expect(run.stdout).toBe("");
      expect(JSON.parse(run.stderr)).toEqual({ status: 400, body: expected });
      expectNoLeak(run.stderr);
    });
  });

  it("reports a transport failure by origin only", async () => {
    server = createServer();
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server!.close(resolve));
    server = undefined;
    process.env["CONVERT_ADMIN_TOKEN"] = TOKEN;
    const run = await cli(
      "config",
      "export",
      "--url",
      `http://127.0.0.1:${port}/admin`,
      "--tenant-id",
      TENANT,
    );
    expect(run.code).toBe(1);
    expect(JSON.parse(run.stderr)).toEqual({
      error: "cli_error",
      message: `HTTP request to http://127.0.0.1:${port} failed`,
    });
  });

  it("redacts bearer tokens, credential URLs, database URLs and known secrets", () => {
    const text = [
      `Authorization: Bearer ${TOKEN}`,
      "see https://user:pw@host.example.com/path",
      "postgres://app:secret@db:5432/convert",
      `token=${TOKEN}`,
    ].join(" | ");
    const redacted = redactSensitive(text, [TOKEN]);
    expect(redacted).not.toContain(TOKEN);
    expect(redacted).not.toContain("pw@");
    expect(redacted).not.toContain("secret@");
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redactSensitive("Bearer abc.def-123")).toBe("Bearer [REDACTED]");
  });
});

describe("MCP stdio proxy to a remote /v1/mcp", () => {
  const backend = createConvertConfigMcpHandler({ actor: "test", allowedTenantIds: [TENANT] });
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = undefined;
  });

  /** A Streamable HTTP stand-in: `big*` and `reset` misbehave, `rejectNotifications` answers id-less messages with HTTP 400, everything else is answered like `/v1/mcp`. */
  async function remote(limit: number, rejectNotifications = false): Promise<string> {
    server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        void (async () => {
          const text = Buffer.concat(parts).toString("utf8");
          const message = JSON.parse(text) as Record<string, unknown>;
          const pad = "x".repeat(limit * 2);
          if (message["method"] === "big_declared") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: message["id"], result: { pad } }));
            return;
          }
          if (message["method"] === "big_streamed") {
            res.writeHead(200, { "content-type": "application/json" });
            res.write(`{"jsonrpc":"2.0","id":${JSON.stringify(message["id"])},"result":{"pad":"`);
            for (let i = 0; i < 4; i++) res.write(pad);
            res.end('"}}');
            return;
          }
          if (rejectNotifications && !("id" in message)) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify(INVALID));
            return;
          }
          if (message["method"] === "reset") {
            res.writeHead(200, { "content-type": "application/json" });
            res.write('{"jsonrpc":"2.0","id":');
            setTimeout(() => res.destroy(), 20);
            return;
          }
          const reply = await backend.handle(message);
          if (reply === null) {
            res.writeHead(202).end();
            return;
          }
          res.writeHead(reply.error?.code === -32600 ? 400 : 200, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify(reply));
        })();
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function proxy(
    baseUrl: string,
    messages: unknown[],
    maxResponseBytes: number,
    allowedTenantIds?: readonly string[],
  ) {
    const lines: Array<Record<string, unknown>> = [];
    await runConvertMcpHttpProxy({
      baseUrl,
      token: TOKEN,
      input: Readable.from(
        messages.map((m) => `${typeof m === "string" ? m : JSON.stringify(m)}\n`),
      ),
      write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
      maxResponseBytes,
      ...(allowedTenantIds === undefined ? {} : { allowedTenantIds }),
    });
    return lines;
  }

  it("refuses a tenant outside a local allowlist before the request leaves the host", async () => {
    const base = await remote(1024);
    const other = "00000000-0000-4000-8000-0000000000ff";
    const call = (tenantId: string) => ({
      jsonrpc: "2.0",
      id: tenantId,
      method: "tools/call",
      params: { name: "convert_config_export", arguments: { tenant_id: tenantId } },
    });
    const lines = await proxy(
      base,
      [call(other), { jsonrpc: "2.0", id: 1, method: "ping" }],
      1024 * 1024,
      [TENANT],
    );
    expect(lines).toEqual([
      { jsonrpc: "2.0", id: other, error: { code: -32003, message: "forbidden_tenant" } },
      { jsonrpc: "2.0", id: 1, result: {} },
    ]);
  });

  it("bounds the response body, reports the oversize request and keeps serving", async () => {
    const limit = 4096;
    const base = await remote(limit);
    const lines = await proxy(
      base,
      [
        { jsonrpc: "2.0", id: 1, method: "big_declared" },
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "big_streamed" },
        { jsonrpc: "2.0", id: 4, method: "ping" },
      ],
      limit,
    );
    const origin = new URL(base).origin;
    const tooLarge = (id: number) => ({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: `MCP response from ${origin} exceeds the maximum size` },
    });
    expect(lines).toEqual([
      tooLarge(1),
      { jsonrpc: "2.0", id: 2, result: {} },
      tooLarge(3),
      { jsonrpc: "2.0", id: 4, result: {} },
    ]);
  });

  it("reports a response reset mid-stream for that request only and keeps serving", async () => {
    const base = await remote(1024);
    const lines = await proxy(
      base,
      [
        { jsonrpc: "2.0", id: "a", method: "reset" },
        { jsonrpc: "2.0", id: "b", method: "ping" },
      ],
      1024 * 1024,
    );
    expect(lines).toEqual([
      {
        jsonrpc: "2.0",
        id: "a",
        error: { code: -32603, message: `MCP request to ${new URL(base).origin} failed` },
      },
      { jsonrpc: "2.0", id: "b", result: {} },
    ]);
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
  });

  it("emits the remote -32600 for malformed objects and nothing for valid notifications", async () => {
    const base = await remote(1024);
    const lines = await proxy(
      base,
      [
        {},
        { jsonrpc: "1.0", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: null, method: "ping" },
        { jsonrpc: "2.0", id: 9, method: "ping" },
      ],
      1024 * 1024,
    );
    expect(lines).toEqual([INVALID, INVALID, INVALID, { jsonrpc: "2.0", id: 9, result: {} }]);
  });

  it("emits nothing for a valid notification even when the remote answers HTTP 400 -32600", async () => {
    const base = await remote(1024, true);
    expect(
      await proxy(base, [{ jsonrpc: "2.0", method: "notifications/initialized" }], 1024 * 1024),
    ).toEqual([]);
    expect(await proxy(base, [{}], 1024 * 1024)).toEqual([INVALID]);
  });
});
