import { expect, it } from "vitest";
import * as config from "../src/index.ts";

it("exports importers, overlays, the dual-host check and the holdout proof from the package root", () => {
  for (const name of [
    "importVendorConfig",
    "importRebuyExport",
    "importOkendoSurveysExport",
    "importPopConvertExport",
    "formatMigrationReport",
    "ConvertOverlaySchema",
    "resolveProfileOverlay",
    "planOverlayMatrix",
    "verifyHostPortability",
    "createHoldoutProofPlan",
  ] as const) {
    expect(config[name], name).toBeDefined();
  }
});
