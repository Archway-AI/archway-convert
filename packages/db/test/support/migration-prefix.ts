import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MIGRATIONS = new URL("../../migrations/", import.meta.url);

export function migrationPrefix(last: number) {
  const directory = mkdtempSync(join(tmpdir(), "convert-migration-prefix-"));
  const files = readdirSync(MIGRATIONS)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && Number(name.slice(0, 4)) <= last)
    .toSorted();
  for (const file of files) copyFileSync(new URL(file, MIGRATIONS), join(directory, file));
  return { directory, files, clean: () => rmSync(directory, { recursive: true, force: true }) };
}
