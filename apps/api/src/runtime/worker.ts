import { pathToFileURL } from "node:url";
import {
  createConvertWorker,
  wrapHostPortWithShadowFence,
  type ConvertHostPort,
  type SurveyExportPageSink,
  type SurveyExportSink,
} from "@archwayai/convert-host";
import { bindInstalledCommerceHost } from "./commerce.ts";
import { parseRuntimeEnv } from "./env.ts";
import { runService, withRuntimePool } from "./serve.ts";

export async function bootConvertWorker(
  env: Record<string, string | undefined>,
  overrides: {
    hostPort?: ConvertHostPort;
    surveyExportSink?: SurveyExportSink;
    surveyExportPageSink?: SurveyExportPageSink;
    maxPerTenantConcurrency?: number;
    postPurchaseRetentionDays?: number;
    postPurchaseSweepIntervalMs?: number;
  } = {},
) {
  const config = parseRuntimeEnv(env);
  const hostPort =
    config.shadowMode && overrides.hostPort
      ? wrapHostPortWithShadowFence(overrides.hostPort, { sinkUrl: config.shadowSinkUrl })
      : overrides.hostPort;
  const runtime = await withRuntimePool(config, async (pool) => {
    const installed = await bindInstalledCommerceHost(pool, config);
    const handle = createConvertWorker({
      pool,
      hostPort: hostPort ?? installed?.hostPort,
      surveyExportSink:
        overrides.surveyExportSink ??
        (async () => {
          throw new Error("Survey export sink is not configured");
        }),
      surveyExportPageSink: overrides.surveyExportPageSink ?? installed?.surveyExportPageSink,
      concurrency: config.workerConcurrency,
      maxPerTenantConcurrency:
        overrides.maxPerTenantConcurrency ?? config.workerMaxPerTenantConcurrency,
      pollMs: config.workerPollMs,
      postPurchaseRetentionDays:
        overrides.postPurchaseRetentionDays ?? config.postPurchaseRetentionDays,
      postPurchaseSweepIntervalMs:
        overrides.postPurchaseSweepIntervalMs ?? config.postPurchaseSweepIntervalMs,
    });
    await handle.start();
    return { handle, drain: () => handle.stop() };
  });
  return { worker: runtime.handle, pool: runtime.pool, close: runtime.close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runService("convert-worker", () => bootConvertWorker(process.env));
}
