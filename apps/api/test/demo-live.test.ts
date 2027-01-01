import { execFile } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = resolve(import.meta.dirname, "../../../scripts/demo-live.sh");
const DEMO_TENANT_ID = "01950000-0000-7000-8000-000000000001";

interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runDemo(args: readonly string[], env: NodeJS.ProcessEnv): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("bash", [SCRIPT_PATH, ...args], {
      env,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function findExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // continue searching PATH
    }
  }
  throw new Error(`Required executable not found on PATH: ${name}`);
}

function createJqOnlyBinDir(baseDir: string): string {
  const binDir = join(baseDir, "jq-only-bin");
  mkdirSync(binDir, { recursive: true });
  for (const tool of [
    "bash",
    "cat",
    "curl",
    "dirname",
    "grep",
    "jq",
    "mktemp",
    "rm",
    "tail",
    "tr",
  ]) {
    symlinkSync(findExecutable(tool), join(binDir, tool));
  }
  return binDir;
}

describe("scripts/demo-live.sh", () => {
  const cleanupPaths: string[] = [];
  const servers: ReturnType<typeof createServer>[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    for (const dir of cleanupPaths.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints usage and exits 0 for --help", async () => {
    const res = await runDemo(["--help"], process.env);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Usage: ./scripts/demo-live.sh");
    expect(res.stdout).toContain("/ready");
    expect(res.stdout).toContain("/v1/debug/trace-offer");
  });

  it("fails clearly when CONVERT_ADMIN_TOKEN is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "convert-demo-notoken-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "PORT=4420\n", "utf8");

    const res = await runDemo(["--env-file", envFile], {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? dir,
      TMPDIR: dir,
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("CONVERT_ADMIN_TOKEN");
  });

  it("fails with an actionable message when /ready is unavailable", async () => {
    const server = createServer((_req, res) => {
      sendJson(res, 503, { status: "unavailable" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "convert-demo-notready-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "CONVERT_ADMIN_TOKEN=test_admin_token_0123456789abcdef\n", "utf8");

    const res = await runDemo(
      ["--env-file", envFile, "--api-url", `http://127.0.0.1:${addr.port}`],
      {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? dir,
        TMPDIR: dir,
      },
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("/ready");
    expect(res.stderr).toContain("docker compose up -d --build --wait");
  });

  it("provisions via psql, checks config export and trace-offer, and never prints secrets", async () => {
    const adminToken = "secret_convert_admin_token_0123456789abcdef";
    const pgPassword = "secret_convert_pg_password_9876543210";
    const seenPaths: string[] = [];

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seenPaths.push(`${req.method ?? "GET"} ${url.pathname}`);
      if (req.method === "GET" && url.pathname === "/ready") {
        sendJson(res, 200, { status: "ready" });
        return;
      }
      if (req.headers.authorization !== `Bearer ${adminToken}`) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/config/export" &&
        url.searchParams.get("tenantId") === DEMO_TENANT_ID
      ) {
        sendJson(res, 200, { tenantId: DEMO_TENANT_ID, version: 0, profile: {} });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/debug/trace-offer") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        expect(body.tenantId).toBe(DEMO_TENANT_ID);
        sendJson(res, 200, {
          tenantId: DEMO_TENANT_ID,
          tenantActive: true,
          rulesetId: "rs_smoke",
          rulesetSource: "inline",
          offers: [
            {
              variantId: "gid://shopify/ProductVariant/1000000001",
              sourceRuleId: "r_gt_25",
              actionType: "static_variants",
              score: 1,
            },
          ],
          wouldServe: true,
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "convert-demo-live-"));
    cleanupPaths.push(dir);
    const sqlCapture = join(dir, "captured.sql");
    const envCapture = join(dir, "captured-pg.txt");
    const envFile = join(dir, ".env");
    writeFileSync(
      envFile,
      [
        `PORT=${addr.port}`,
        "POSTGRES_PORT=5443",
        "POSTGRES_DB=convert",
        "POSTGRES_USER=postgres",
        `POSTGRES_PASSWORD=${pgPassword}`,
        `CONVERT_ADMIN_TOKEN=${adminToken}`,
      ].join("\n") + "\n",
      "utf8",
    );

    const stubDocker = join(dir, "docker");
    writeFileSync(stubDocker, "#!/usr/bin/env bash\nexit 1\n", "utf8");
    chmodSync(stubDocker, 0o755);

    const stubPsql = join(dir, "psql");
    writeFileSync(
      stubPsql,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `cat > "${sqlCapture}"`,
        `printf '%s|%s|%s|%s|%s\\n' "\${PGHOST:-}" "\${PGPORT:-}" "\${PGUSER:-}" "\${PGDATABASE:-}" "\${PGPASSWORD:-}" > "${envCapture}"`,
        `echo "${DEMO_TENANT_ID}"`,
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(stubPsql, 0o755);

    const res = await runDemo(["--env-file", envFile], {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? dir,
      TMPDIR: dir,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Live local demo succeeded.");
    expect(res.stdout).toContain(DEMO_TENANT_ID);
    expect(res.stdout).toContain('"wouldServe": true');
    expect(res.stdout).toContain("gid://shopify/ProductVariant/1000000001");
    expect(res.stdout).toContain("${CONVERT_ADMIN_TOKEN}");
    expect(res.stdout).not.toContain(adminToken);
    expect(res.stderr).not.toContain(adminToken);
    expect(res.stdout).not.toContain(pgPassword);
    expect(res.stderr).not.toContain(pgPassword);
    expect(seenPaths).toEqual([
      "GET /ready",
      "GET /v1/config/export",
      "POST /v1/debug/trace-offer",
    ]);

    const sql = readFileSync(sqlCapture, "utf8");
    expect(sql).toContain("convert.tenants");
    expect(sql).toContain("app.workspace_id");
    expect(sql).toContain("demo-local");
    expect(readFileSync(envCapture, "utf8").trim()).toBe(
      `127.0.0.1|5443|postgres|convert|${pgPassword}`,
    );
  });

  it("fails when trace-offer returns empty offers", async () => {
    const adminToken = "test_admin_token_0123456789abcdef";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/ready") {
        sendJson(res, 200, { status: "ready" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/config/export") {
        sendJson(res, 200, { tenantId: DEMO_TENANT_ID, version: 0, profile: {} });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/debug/trace-offer") {
        sendJson(res, 200, {
          tenantId: DEMO_TENANT_ID,
          tenantActive: true,
          offers: [],
          wouldServe: false,
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "convert-demo-empty-"));
    cleanupPaths.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `CONVERT_ADMIN_TOKEN=${adminToken}\n`, "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--tenant-id",
        DEMO_TENANT_ID,
      ],
      {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? dir,
        TMPDIR: dir,
      },
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("active decision with offers");
  });

  it("fails closed in the jq fallback path when trace-offer returns wouldServe=false and empty offers", async () => {
    const adminToken = "test_admin_token_0123456789abcdef";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/ready") {
        sendJson(res, 200, { status: "ready" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/config/export") {
        sendJson(res, 200, { tenantId: DEMO_TENANT_ID, version: 0, profile: {} });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/debug/trace-offer") {
        sendJson(res, 200, {
          tenantId: DEMO_TENANT_ID,
          tenantActive: true,
          offers: [],
          wouldServe: false,
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "convert-demo-jq-empty-"));
    cleanupPaths.push(dir);
    const binDir = createJqOnlyBinDir(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `CONVERT_ADMIN_TOKEN=${adminToken}\n`, "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--tenant-id",
        DEMO_TENANT_ID,
      ],
      {
        PATH: binDir,
        HOME: dir,
        TMPDIR: dir,
      },
    );
    expect(res.code).not.toBe(0);
    expect(res.stdout).not.toContain("Live local demo succeeded.");
    expect(res.stderr).toContain("active decision with offers");
  });

  it("fails closed in the jq fallback path when config export returns a mismatched tenantId", async () => {
    const adminToken = "test_admin_token_0123456789abcdef";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/ready") {
        sendJson(res, 200, { status: "ready" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/config/export") {
        sendJson(res, 200, {
          tenantId: "01950000-0000-7000-8000-999999999999",
          version: 0,
          profile: {},
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "convert-demo-jq-export-mismatch-"));
    cleanupPaths.push(dir);
    const binDir = createJqOnlyBinDir(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `CONVERT_ADMIN_TOKEN=${adminToken}\n`, "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--tenant-id",
        DEMO_TENANT_ID,
      ],
      {
        PATH: binDir,
        HOME: dir,
        TMPDIR: dir,
      },
    );
    expect(res.code).not.toBe(0);
    expect(res.stdout).not.toContain("Live local demo succeeded.");
    expect(res.stderr).toContain("did not match tenantId");
  });

  it("succeeds in the jq fallback path when export and trace-offer return an active decision with offers", async () => {
    const adminToken = "test_admin_token_0123456789abcdef";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/ready") {
        sendJson(res, 200, { status: "ready" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/config/export") {
        sendJson(res, 200, { tenantId: DEMO_TENANT_ID, version: 0, profile: {} });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/debug/trace-offer") {
        sendJson(res, 200, {
          tenantId: DEMO_TENANT_ID,
          tenantActive: true,
          rulesetId: "rs_smoke",
          rulesetSource: "inline",
          offers: [
            {
              variantId: "gid://shopify/ProductVariant/1000000001",
              sourceRuleId: "r_gt_25",
              actionType: "static_variants",
              score: 1,
            },
          ],
          wouldServe: true,
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const dir = mkdtempSync(join(tmpdir(), "convert-demo-jq-ok-"));
    cleanupPaths.push(dir);
    const binDir = createJqOnlyBinDir(dir);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `CONVERT_ADMIN_TOKEN=${adminToken}\n`, "utf8");

    const res = await runDemo(
      [
        "--env-file",
        envFile,
        "--api-url",
        `http://127.0.0.1:${addr.port}`,
        "--tenant-id",
        DEMO_TENANT_ID,
      ],
      {
        PATH: binDir,
        HOME: dir,
        TMPDIR: dir,
      },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Live local demo succeeded.");
    expect(res.stdout).toContain('"wouldServe": true');
  });
});
