import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateConvertProfileJsonSchema } from "../dist/schema.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(scriptDir, "../schemas/convert-profile.v1.schema.json");
const checkOnly = process.argv.includes("--check");

const serialized = `${JSON.stringify(generateConvertProfileJsonSchema(), null, 2)}\n`;

if (checkOnly) {
  let existing = "";
  try {
    existing = readFileSync(outPath, "utf8");
  } catch {
    console.error(`Missing generated schema file: ${outPath}`);
    process.exit(1);
  }
  if (existing !== serialized) {
    console.error(
      `Published JSON Schema drift detected in ${outPath}. Run: pnpm --filter @archwayai/convert-config run schema:generate`,
    );
    process.exit(1);
  }
  console.log("schema ok");
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, serialized, "utf8");
  console.log(`Generated ${outPath}`);
}
