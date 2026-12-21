// Starts one throwaway PostgreSQL 18 server for the test run (using TEST_DATABASE_URL,
// local PostgreSQL 18 binaries, or an ephemeral postgres:18-alpine Docker container),
// builds a template database with every migration applied, and shares both with test files via `provide`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrate } from "../../src/migrate.ts";
import { TestPool } from "./test-pool.ts";

declare module "vitest" {
  export interface ProvidedContext {
    pgAdminUrl: string;
    pgTemplate: string;
  }
}

function noop(): void {}

function findPgBin(): string | null {
  const candidates: string[] = [];
  if (process.env["PG_BIN"]) {
    candidates.push(process.env["PG_BIN"]);
  }
  candidates.push(
    "/opt/homebrew/opt/postgresql@18/bin",
    "/usr/local/opt/postgresql@18/bin",
    "/usr/lib/postgresql/18/bin",
  );
  try {
    const postgres = execFileSync("which", ["postgres"], { encoding: "utf8" }).trim();
    if (postgres) {
      candidates.push(dirname(realpathSync(postgres)));
    }
  } catch {
    // Not on PATH; continue checking candidates.
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"))) {
      return dir;
    }
  }
  return null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForPostgres(connectionString: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client({ connectionString });
    try {
      await client.connect();
      await client.query("select 1");
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`Timed out waiting for PostgreSQL 18 to become ready: ${String(lastError)}`);
}

async function startLocalPostgres(bin: string): Promise<{ adminUrl: string; stop: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "archway-convert-pg18-"));
  const data = join(dir, "data");
  const port = await freePort();
  try {
    execFileSync(
      join(bin, "initdb"),
      ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-sync"],
      { stdio: "pipe" },
    );
    execFileSync(
      join(bin, "pg_ctl"),
      [
        "-D",
        data,
        "-w",
        "-l",
        join(dir, "server.log"),
        "-o",
        `-p ${port} -h 127.0.0.1 -k ${dir} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
        "start",
      ],
      { stdio: "pipe" },
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  return {
    adminUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop: () => {
      try {
        execFileSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], {
          stdio: "ignore",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

async function startDockerPostgres(): Promise<{ adminUrl: string; stop: () => void }> {
  const port = await freePort();
  const containerName = `archway-convert-test-pg18-${process.pid}-${Date.now()}`;
  const image = process.env["TEST_POSTGRES_IMAGE"] ?? "postgres:18-alpine";
  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "-e",
      "POSTGRES_PASSWORD=postgres",
      "-p",
      `127.0.0.1:${port}:5432`,
      image,
      "-c",
      "fsync=off",
      "-c",
      "synchronous_commit=off",
      "-c",
      "full_page_writes=off",
    ],
    { stdio: "pipe" },
  );

  const adminUrl = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
  const stop = (): void => {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    } catch {
      // Container already stopped and removed via --rm.
    }
  };

  try {
    await waitForPostgres(adminUrl);
  } catch (error) {
    stop();
    throw error;
  }

  return { adminUrl, stop };
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let adminUrl = process.env["TEST_DATABASE_URL"] ?? "";
  let stopServer: () => void = noop;

  if (!adminUrl) {
    const bin = findPgBin();
    if (bin) {
      try {
        const started = await startLocalPostgres(bin);
        adminUrl = started.adminUrl;
        stopServer = started.stop;
      } catch {
        // Fall back to ephemeral Docker PostgreSQL 18 (e.g., when macOS SysV shmmni slots are full).
        const started = await startDockerPostgres();
        adminUrl = started.adminUrl;
        stopServer = started.stop;
      }
    } else {
      const started = await startDockerPostgres();
      adminUrl = started.adminUrl;
      stopServer = started.stop;
    }
  }

  const template = `convert_template_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
  admin.on("error", () => {});
  await admin.connect();
  await admin.query(`create database ${template}`);
  const url = new URL(adminUrl);
  url.pathname = `/${template}`;
  const templatePool = new TestPool({ connectionString: url.toString(), max: 1 });
  try {
    await migrate(templatePool);
  } catch (error) {
    await templatePool.end().catch(() => {});
    await admin.query(`drop database if exists ${template} with (force)`).catch(() => {});
    await admin.end().catch(() => {});
    stopServer();
    throw error;
  }
  await templatePool.end();

  project.provide("pgAdminUrl", adminUrl);
  project.provide("pgTemplate", template);

  return async () => {
    try {
      await admin.query(`drop database if exists ${template} with (force)`);
    } finally {
      await admin.end();
      stopServer();
    }
  };
}
