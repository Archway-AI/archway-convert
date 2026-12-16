import { expectTypeOf, it } from "vitest";
import type { ExportProfileResult } from "@archwayai/convert-config";
import type { createConvertMcpServer } from "../src/index.ts";
declare const server: ReturnType<typeof createConvertMcpServer>;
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
