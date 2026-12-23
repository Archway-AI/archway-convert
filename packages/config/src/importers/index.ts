import { scanForSecretsOrPii } from "../schema.ts";
import type { ImportMigrationResult, ImportOptions, ImportVendor, ImportWarning } from "./core.ts";
import { importOkendoSurveysExport } from "./okendo-surveys.ts";
import { importPopConvertExport } from "./pop-convert.ts";
import { importRebuyExport } from "./rebuy.ts";

export {
  ImportInputError,
  ImportValidationError,
  type ImportMigrationResult,
  type ImportOptions,
  type ImportSummary,
  type ImportVendor,
  type ImportWarning,
  type ImportWarningCode,
} from "./core.ts";
export { importOkendoSurveysExport, importPopConvertExport, importRebuyExport };

const IMPORTERS: Record<
  ImportVendor,
  (raw: unknown, options?: ImportOptions) => ImportMigrationResult
> = {
  rebuy: importRebuyExport,
  "okendo-surveys": importOkendoSurveysExport,
  "pop-convert": importPopConvertExport,
};

const VENDOR_NAMES: Record<ImportVendor, string> = {
  rebuy: "Rebuy",
  "okendo-surveys": "Okendo Surveys",
  "pop-convert": "Pop Convert",
};

export const IMPORT_VENDORS = Object.keys(IMPORTERS) as readonly ImportVendor[];

/** One entry point for every competitor importer. Same input, same output: no clock, randomness or network. */
export function importVendorConfig(
  vendor: ImportVendor,
  rawExport: unknown,
  options: ImportOptions = {},
): ImportMigrationResult {
  const importer = Object.hasOwn(IMPORTERS, vendor) ? IMPORTERS[vendor] : undefined;
  if (!importer)
    throw new Error(`Unknown import vendor; expected one of ${IMPORT_VENDORS.join(", ")}`);
  return importer(rawExport, options);
}

const WARNING_TITLES: Record<ImportWarning["code"], string> = {
  secret_scrubbed: "Secrets removed",
  pii_scrubbed: "Personal data removed",
  unsupported: "Not supported",
  dropped: "Dropped",
  approximated: "Approximated",
};

/** Renders the migration gap report as Markdown. The report carries paths and reasons, never vendor values. */
export function formatMigrationReport(result: ImportMigrationResult): string {
  const { summary } = result;
  const lines = [
    `# ${VENDOR_NAMES[result.vendor]} migration report`,
    "",
    "| Resource | Imported |",
    "| --- | ---: |",
    `| Rulesets | ${summary.rulesets} |`,
    `| Blocks | ${summary.blocks} |`,
    `| Promo placements | ${summary.promos} |`,
    `| Surveys | ${summary.surveys} |`,
    "",
    "## Not migrated",
    "",
    ...(result.unmappedFeatures.length === 0
      ? ["Every feature in the export has a Convert equivalent."]
      : result.unmappedFeatures.map((f) => `- ${cell(f)}`)),
  ];
  for (const code of Object.keys(WARNING_TITLES) as ImportWarning["code"][]) {
    const group = result.warnings.filter((w) => w.code === code);
    if (group.length === 0) continue;
    lines.push(
      "",
      `## ${WARNING_TITLES[code]} (${group.length})`,
      "",
      "| Path | Detail |",
      "| --- | --- |",
    );
    for (const w of group) lines.push(`| \`${cell(w.path)}\` | ${cell(w.message)} |`);
  }
  lines.push(
    "",
    "## Next steps",
    "",
    "1. Validate the profile with `convert_config_validate`.",
    "2. Review the plan with `convert_config_diff`.",
    "3. Apply only after a person approves the plan.",
    "",
  );
  const report = lines.join("\n");
  if (scanForSecretsOrPii(report).length > 0) {
    throw new Error("Migration report would contain a secret or personal data");
  }
  return report;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/`/g, "'").replace(/\s+/g, " ");
}
