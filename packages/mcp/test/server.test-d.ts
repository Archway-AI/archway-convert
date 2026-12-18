import { expectTypeOf, it } from "vitest";
import type { ConvertProfile, ExportProfileResult } from "@archwayai/convert-config";
import type { ToolInput, createConvertMcpServer } from "../src/index.ts";
declare const server: ReturnType<typeof createConvertMcpServer>;
declare const profile: ConvertProfile;
it("types tool arguments and responses", () => {
  const result = server.callTool("convert_config_export", { tenantId: "id" });
  expectTypeOf(result).toEqualTypeOf<Promise<ExportProfileResult>>();
  // @ts-expect-error tenant required
  server.callTool("convert_survey_summary", { surveyKey: "source" });
  // @ts-expect-error session owns actor
  server.callTool("convert_config_export", { tenantId: "id", actor: "operator" });
  const cart = { currencyCode: "USD", subtotalCents: 0, lines: [] };
  server.callTool("convert_rules_preview", {
    tenantId: "id",
    cart,
    rulesetKey: "k",
    countryCode: "CA",
  });
  server.callTool("convert_rules_preview", {
    tenantId: "id",
    cart,
    rulesetKey: "k",
    // @ts-expect-error preview context is typed
    countryCode: 1,
  });
  // @ts-expect-error unknown tool
  server.callTool("convert_config_delete", { tenantId: "id" });
});

it("keeps expectedRevision off legacy apply and on promotion", () => {
  const expectedRevision = "cfg_0123456789abcdef";
  const revisionOnly = { tenantId: "id", profile, expectedRevision };
  const versionAndRevision = { tenantId: "id", profile, expectedVersion: 1, expectedRevision };
  // @ts-expect-error legacy apply has no revision guard
  const apply1: ToolInput<"convert_config_apply"> = revisionOnly;
  // @ts-expect-error legacy apply rejects a revision alongside a version
  const apply2: ToolInput<"convert_config_apply"> = versionAndRevision;
  const promote: ToolInput<"convert_promote_winner"> = {
    tenantId: "id",
    experimentKey: "exp",
    winnerVariantKey: "b",
    expectedRevision,
  };
  void [apply1, apply2, promote];
});
