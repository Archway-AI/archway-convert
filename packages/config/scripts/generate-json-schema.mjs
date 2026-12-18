import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateConvertConfigV1JsonSchema } from "../dist/envelope-v1.js";
import { generateConvertProfileJsonSchema } from "../dist/schema.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const checkOnly = process.argv.includes("--check");
const outputs = [
  ["../schemas/convert-profile.v1.schema.json", generateConvertProfileJsonSchema()],
  ["../schemas/archway.convert.config.v1.schema.json", generateConvertConfigV1JsonSchema()],
];

let drift = false;
for (const [relPath, schema] of outputs) {
  const outPath = resolve(scriptDir, relPath);
  const serialized = `${JSON.stringify(schema, null, 2)}\n`;
  if (!checkOnly) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized, "utf8");
    console.log(`Generated ${outPath}`);
    continue;
  }
  let existing = "";
  try {
    existing = readFileSync(outPath, "utf8");
  } catch {
    console.error(`Missing generated schema file: ${outPath}`);
    drift = true;
    continue;
  }
  if (existing !== serialized) {
    console.error(
      `Published JSON Schema drift detected in ${outPath}. Run: pnpm --filter @archwayai/convert-config run schema:generate`,
    );
    drift = true;
  }
}
if (checkOnly) {
  if (drift) process.exit(1);
  console.log("schema ok");
}
