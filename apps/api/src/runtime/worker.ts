import { pathToFileURL } from "node:url";
import {
  createConvertWorker,
  type ConvertHostPort,
  type SurveyExportSink,
} from "@archwayai/convert-host";
import { parseRuntimeEnv } from "./env.ts";
import { runService, withRuntimePool } from "./serve.ts";

export async function bootConvertWorker(
  env: Record<string, string | undefined>,
  overrides: { hostPort?: ConvertHostPort; surveyExportSink?: SurveyExportSink } = {},
) {
  const config = parseRuntimeEnv(env);
  const runtime = await withRuntimePool(config, async (pool) => {
    const handle = createConvertWorker({
      pool,
      hostPort: overrides.hostPort,
      surveyExportSink:
        overrides.surveyExportSink ??
        (async () => {
          throw new Error("Survey export sink is not configured");
        }),
      concurrency: config.workerConcurrency,
      pollMs: config.workerPollMs,
    });
    await handle.start();
    return { handle, drain: () => handle.stop() };
  });
  return { worker: runtime.handle, pool: runtime.pool, close: runtime.close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runService("convert-worker", () => bootConvertWorker(process.env));
}
