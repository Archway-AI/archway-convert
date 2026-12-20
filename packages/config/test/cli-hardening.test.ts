import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { requireDatabaseTls } from "../src/config-cli.ts";
import { MAX_CONFIG_BODY_BYTES } from "../src/json-shape.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

const TENANT = "00000000-0000-4000-8000-000000000001";

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { stdout: (c) => out.push(c), stderr: (c) => err.push(c) });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

const message = (stderr: string): string =>
  String((JSON.parse(stderr) as { message?: string }).message ?? "");

const mkfifo = (path: string): void => {
  execFileSync("mkfifo", [path]);
};

const tmp = mkdtempSync(join(tmpdir(), "convert-cli-hardening-"));
const configFile = join(tmp, "profile.json");
writeFileSync(configFile, JSON.stringify(makeSampleProfile()));

describe("config CLI argv and environment hardening (M-11)", () => {
  const savedEnv = { ...process.env };

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const key of ["DATABASE_URL", "CONVERT_DATABASE_SSL_OPTIONAL", "CONVERT_URL"]) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it.each([
    ["validate", ["validate", configFile]],
    ["apply", ["apply", configFile, "--tenant-id", TENANT]],
    ["export", ["export", "--tenant-id", TENANT]],
    ["config export", ["config", "export", "--tenant-id", TENANT]],
    ["config apply", ["config", "apply", configFile, "--tenant-id", TENANT]],
    ["mcp", ["mcp"]],
  ])("refuses --database-url on argv for %s", async (_label, argv) => {
    const run = await cli(...argv, "--database-url", "postgres://u:p@db.example.com/convert");
    expect(run.code).toBe(1);
    expect(message(run.stderr)).toBe(
      "Pass DATABASE_URL via environment variable, not --database-url argv",
    );
    expect(run.stderr).not.toContain("db.example.com");
  });

  it("refuses --database-url written as --database-url=<value>", async () => {
    const run = await cli("export", "--tenant-id", TENANT, "--database-url=postgres://u:p@h/db");
    expect(run.code).toBe(1);
    expect(message(run.stderr)).toBe(
      "Pass DATABASE_URL via environment variable, not --database-url argv",
    );
  });

  describe("DATABASE_URL TLS enforcement", () => {
    it.each([
      "postgres://postgres:postgres@127.0.0.1:5432/convert",
      "postgres://postgres@127.7.0.9:5432/convert",
      "postgres://postgres@localhost:5432/convert",
      "postgres://postgres@[::1]:5432/convert",
      "postgres:///convert?host=/var/run/postgresql",
      "postgres://db.example.com:5432/convert?sslmode=require",
      "postgres://db.example.com:5432/convert?sslmode=verify-ca",
      "postgres://db.example.com:5432/convert?sslmode=verify-full",
    ])("accepts %s", (url) => {
      expect(requireDatabaseTls(url)).toBe(url);
    });

    it.each([
      "postgres://db.example.com:5432/convert",
      "postgres://db.example.com:5432/convert?sslmode=disable",
      "postgres://db.example.com:5432/convert?sslmode=prefer",
      "postgres://db.example.com:5432/convert?sslmode=allow",
    ])("rejects %s without echoing it", (url) => {
      expect(() => requireDatabaseTls(url)).toThrowError(/sslmode/);
      try {
        requireDatabaseTls(url);
      } catch (error) {
        expect((error as Error).message).not.toContain("db.example.com");
      }
    });

    it("accepts a plaintext remote host only with the explicit operator override", () => {
      const url = "postgres://db.example.com:5432/convert";
      process.env["CONVERT_DATABASE_SSL_OPTIONAL"] = "true";
      expect(requireDatabaseTls(url)).toBe(url);
      process.env["CONVERT_DATABASE_SSL_OPTIONAL"] = "yes";
      expect(() => requireDatabaseTls(url)).toThrowError(/sslmode/);
    });

    it("refuses a plaintext remote DATABASE_URL from the CLI", async () => {
      process.env["DATABASE_URL"] = "postgres://u:p@db.example.com:5432/convert";
      const run = await cli("export", "--tenant-id", TENANT);
      expect(run.code).toBe(1);
      expect(message(run.stderr)).toMatch(/sslmode/);
      expect(run.stderr).not.toContain("db.example.com");
    });
  });

  describe("user-supplied file paths", () => {
    it("refuses a FIFO instead of blocking on it", async () => {
      const fifo = join(tmp, "fifo.json");
      mkfifo(fifo);
      try {
        const run = await cli("validate", fifo);
        expect(run.code).toBe(1);
        expect(message(run.stderr)).toMatch(/regular file/);
      } finally {
        rmSync(fifo, { force: true });
      }
    });

    it("refuses a symlink that points at a FIFO", async () => {
      const fifo = join(tmp, "target.fifo");
      const link = join(tmp, "link.json");
      mkfifo(fifo);
      symlinkSync(fifo, link);
      try {
        const run = await cli("validate", link);
        expect(run.code).toBe(1);
        expect(message(run.stderr)).toMatch(/regular file/);
      } finally {
        rmSync(link, { force: true });
        rmSync(fifo, { force: true });
      }
    });

    it("accepts a symlink to a regular file", async () => {
      const link = join(tmp, "good-link.json");
      symlinkSync(configFile, link);
      try {
        const run = await cli("validate", link);
        expect(run.code).toBe(0);
        expect(JSON.parse(run.stdout).valid).toBe(true);
      } finally {
        rmSync(link, { force: true });
      }
    });

    it("refuses a file over the config body limit", async () => {
      const big = join(tmp, "big.json");
      writeFileSync(big, `{"pad":"${"x".repeat(MAX_CONFIG_BODY_BYTES)}"}`);
      try {
        const run = await cli("validate", big);
        expect(run.code).toBe(1);
        expect(message(run.stderr)).toMatch(/exceeds/);
      } finally {
        rmSync(big, { force: true });
      }
    });

    it("refuses an oversized overlay for config validate", async () => {
      const big = join(tmp, "big-overlay.json");
      writeFileSync(big, `{"pad":"${"x".repeat(MAX_CONFIG_BODY_BYTES)}"}`);
      try {
        const run = await cli("config", "validate", configFile, "--overlay", big);
        expect(run.code).toBe(1);
        expect(message(run.stderr)).toMatch(/exceeds/);
      } finally {
        rmSync(big, { force: true });
      }
    });
  });
});

describe("mcp CLI tenant allowlist (H-3)", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    for (const key of ["DATABASE_URL", "CONVERT_ALLOWED_TENANT_IDS", "CONVERT_URL"]) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it("fails closed in direct-database mode without an allowlist", async () => {
    process.env["DATABASE_URL"] = "postgres://postgres@127.0.0.1:5432/convert";
    const run = await cli("mcp");
    expect(run.code).toBe(1);
    expect(message(run.stderr)).toMatch(/--allowed-tenant-ids/);
    expect(message(run.stderr)).toMatch(/--allow-all-tenants/);
  });

  it("rejects a non-UUID entry and an empty allowlist", async () => {
    process.env["DATABASE_URL"] = "postgres://postgres@127.0.0.1:5432/convert";
    for (const value of ["not-a-uuid", "", ",", `${TENANT},nope`]) {
      const run = await cli("mcp", "--allowed-tenant-ids", value);
      expect(run.code, value).toBe(1);
      expect(message(run.stderr), value).toMatch(/tenant/i);
    }
  });

  it("refuses --allowed-tenant-ids together with --allow-all-tenants", async () => {
    process.env["DATABASE_URL"] = "postgres://postgres@127.0.0.1:5432/convert";
    const run = await cli("mcp", "--allowed-tenant-ids", TENANT, "--allow-all-tenants");
    expect(run.code).toBe(1);
    expect(message(run.stderr)).toMatch(/either/i);
  });

  it("reads the allowlist from CONVERT_ALLOWED_TENANT_IDS", async () => {
    process.env["DATABASE_URL"] = "postgres://postgres@127.0.0.1:5432/convert";
    process.env["CONVERT_ALLOWED_TENANT_IDS"] = "not-a-uuid";
    const run = await cli("mcp");
    expect(run.code).toBe(1);
    expect(message(run.stderr)).toMatch(/tenant/i);
  });
});
