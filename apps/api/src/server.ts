import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";

export interface RunningServer {
  readonly port: number;
  close(): Promise<void>;
}

/** Serves the app on Node 24's HTTP server. Resolves once it is listening. */
export function serveApi(
  app: Hono,
  options: { readonly port: number; readonly hostname: string },
): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    const server = serve(
      { fetch: app.fetch, port: options.port, hostname: options.hostname },
      (info: AddressInfo) => {
        resolve({
          port: info.port,
          close: () =>
            new Promise<void>((done, fail) => {
              server.close((error) => (error ? fail(error) : done()));
            }),
        });
      },
    );
    // A port in use or a bad hostname fails the start instead of leaving the caller waiting forever.
    server.once("error", reject);
  });
}
