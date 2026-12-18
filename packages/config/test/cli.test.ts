import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant } from "@archwayai/convert-db";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import { runCli } from "../src/cli.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

function createBuffers(): {
  stdout: string[];
  stderr: string[];
  io: { stdout: (chunk: string) => void; stderr: (chunk: string) => void };
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (chunk: string) => stdout.push(chunk),
      stderr: (chunk: string) => stderr.push(chunk),
    },
  };
}

describe("archway-convert-config CLI", () => {
  let tmpDir: string;
  let db: TestDb;
  let tenantId: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "convert-cli-test-"));
    db = await createTestDb();
    const tenant = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:987654321",
      host: "shopify",
      deployment: "shopify",
      shopId: "987654321",
      displayName: "CLI Tenant",
    });
    tenantId = tenant.tenantId;
  });

  afterAll(async () => {
    await db.drop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates, canonicalizes, diffs offline profiles, and rejects unknown/malformed flags", async () => {
    const fileA = join(tmpDir, "a.json");
    const fileB = join(tmpDir, "b.json");
    const profileA = makeSampleProfile();
    const profileB = makeSampleProfile();
    profileB.surveys[0]!.prompt = "Where did you hear about us?";

    writeFileSync(fileA, JSON.stringify(profileA, null, 2));
    writeFileSync(fileB, JSON.stringify(profileB, null, 2));

    const valBuf = createBuffers();
    expect(await runCli(["validate", fileA], valBuf.io)).toBe(0);
    expect(JSON.parse(valBuf.stdout.join("")).valid).toBe(true);

    const diffBuf = createBuffers();
    expect(await runCli(["diff", fileA, fileB], diffBuf.io)).toBe(0);
    const diffOut = JSON.parse(diffBuf.stdout.join(""));
    expect(diffOut.hasChanges).toBe(true);
    expect(diffOut.summary.updated).toBe(1);

    // Unknown flag typo must fail instead of silently dropping concurrency checks.
    const badFlagBuf = createBuffers();
    expect(await runCli(["apply", fileA, "--expected_version", "0"], badFlagBuf.io)).toBe(1);
    expect(badFlagBuf.stderr.join("")).toMatch(/Unknown flag/i);

    // Ambiguous diff with 2 files + --tenant-id must fail.
    const ambigBuf = createBuffers();
    expect(await runCli(["diff", fileA, fileB, "--tenant-id", tenantId], ambigBuf.io)).toBe(1);
  });

  it("supports live PG18 apply --dry-run, --flag=value, export --profile-only, and rejects stale expected-version", async () => {
    const file = join(tmpDir, "profile.json");
    writeFileSync(file, JSON.stringify(makeSampleProfile(), null, 2));

    const dryBuf = createBuffers();
    expect(
      await runCli(
        [
          "apply",
          file,
          `--database-url=${db.connectionString}`,
          `--tenant-id=${tenantId}`,
          "--expected-version=0",
          "--dry-run",
        ],
        dryBuf.io,
      ),
    ).toBe(0);
    expect(JSON.parse(dryBuf.stdout.join("")).dryRun).toBe(true);

    const applyBuf = createBuffers();
    expect(
      await runCli(
        [
          "apply",
          file,
          "--database-url",
          db.connectionString,
          "--tenant-id",
          tenantId,
          "--expected-version",
          "0",
          "--actor",
          "cli-test",
        ],
        applyBuf.io,
      ),
    ).toBe(0);
    const applied = JSON.parse(applyBuf.stdout.join(""));
    expect(applied.applied).toBe(true);
    expect(applied.version).toBe(1);

    expect(applyBuf.stdout.join("") + applyBuf.stderr.join("")).not.toContain("postgres://");

    const exportBuf = createBuffers();
    expect(
      await runCli(
        [
          "export",
          "--database-url",
          db.connectionString,
          "--tenant-id",
          tenantId,
          "--profile-only",
        ],
        exportBuf.io,
      ),
    ).toBe(0);
    expect(JSON.parse(exportBuf.stdout.join("")).schemaVersion).toBe("1.0.0");

    // Stale version fails with exit code 2.
    const conflictBuf = createBuffers();
    expect(
      await runCli(
        [
          "apply",
          file,
          "--database-url",
          db.connectionString,
          "--tenant-id",
          tenantId,
          "--expected-version=0",
        ],
        conflictBuf.io,
      ),
    ).toBe(2);

    // Empty expected-version must be rejected (not coerced to 0).
    const emptyVerBuf = createBuffers();
    expect(
      await runCli(
        [
          "apply",
          file,
          "--database-url",
          db.connectionString,
          "--tenant-id",
          tenantId,
          "--expected-version=",
        ],
        emptyVerBuf.io,
      ),
    ).toBe(1);
  });
});
