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
  const savedDatabaseUrl = process.env["DATABASE_URL"];

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "convert-cli-test-"));
    db = await createTestDb();
    // A connection string on argv is readable by any other process on the host, so the CLI takes it from the
    // environment only. The test database is on loopback, so it needs no sslmode.
    process.env["DATABASE_URL"] = db.connectionString;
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
    if (savedDatabaseUrl === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = savedDatabaseUrl;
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
        ["apply", file, `--tenant-id=${tenantId}`, "--expected-version=0", "--dry-run"],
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
          "--tenant-id",
          tenantId,
          "--expected-version",
          "0",
          "--actor",
          "cli-test",
          "--confirm",
        ],
        applyBuf.io,
      ),
    ).toBe(0);
    const applied = JSON.parse(applyBuf.stdout.join(""));
    expect(applied.applied).toBe(true);
    expect(applied.version).toBe(1);

    expect(applyBuf.stdout.join("") + applyBuf.stderr.join("")).not.toContain("postgres://");

    const exportBuf = createBuffers();
    expect(await runCli(["export", "--tenant-id", tenantId, "--profile-only"], exportBuf.io)).toBe(
      0,
    );
    expect(JSON.parse(exportBuf.stdout.join("")).schemaVersion).toBe("1.0.0");

    // Stale version fails with exit code 2.
    const conflictBuf = createBuffers();
    expect(
      await runCli(
        ["apply", file, "--tenant-id", tenantId, "--expected-version=0", "--confirm"],
        conflictBuf.io,
      ),
    ).toBe(2);

    // Empty expected-version must be rejected (not coerced to 0).
    const emptyVerBuf = createBuffers();
    expect(
      await runCli(["apply", file, "--tenant-id", tenantId, "--expected-version="], emptyVerBuf.io),
    ).toBe(1);
  });

  it("defaults apply to a dry run and gates --force behind --confirm (M-11)", async () => {
    const file = join(tmpDir, "legacy-apply.json");
    const profile = makeSampleProfile();
    profile.surveys[0]!.prompt = "What almost stopped you from ordering?";
    writeFileSync(file, JSON.stringify(profile, null, 2));

    const before = createBuffers();
    expect(await runCli(["export", "--tenant-id", tenantId], before.io)).toBe(0);
    const startVersion = JSON.parse(before.stdout.join("")).version as number;
    const version = (n: number) => `--expected-version=${n}`;

    // No --confirm: a plan, never a write, even though every concurrency precondition is satisfied.
    const plan = createBuffers();
    expect(
      await runCli(["apply", file, "--tenant-id", tenantId, version(startVersion)], plan.io),
    ).toBe(0);
    expect(JSON.parse(plan.stdout.join("")).dryRun).toBe(true);

    const after = createBuffers();
    expect(await runCli(["export", "--tenant-id", tenantId], after.io)).toBe(0);
    expect(JSON.parse(after.stdout.join("")).version).toBe(startVersion);

    const forced = createBuffers();
    expect(await runCli(["apply", file, "--tenant-id", tenantId, "--force"], forced.io)).toBe(1);
    expect(JSON.parse(forced.stderr.join("")).message).toMatch(/--force .*--confirm/);

    const bothBuf = createBuffers();
    expect(
      await runCli(["apply", file, "--tenant-id", tenantId, "--confirm", "--dry-run"], bothBuf.io),
    ).toBe(1);
    expect(JSON.parse(bothBuf.stderr.join("")).message).toMatch(/mutually exclusive/);

    const live = createBuffers();
    expect(
      await runCli(
        ["apply", file, "--tenant-id", tenantId, version(startVersion), "--confirm"],
        live.io,
      ),
    ).toBe(0);
    expect(JSON.parse(live.stdout.join("")).applied).toBe(true);
    expect(JSON.parse(live.stdout.join("")).version).toBe(startVersion + 1);
  });
});
