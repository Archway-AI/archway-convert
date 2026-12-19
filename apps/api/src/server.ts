import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";

export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const DEFAULT_HEADERS_TIMEOUT_MS = 66_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface NodeServerHardeningOptions {
  readonly keepAliveTimeoutMs?: number | undefined;
  readonly headersTimeoutMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

export interface RunningServer {
  readonly port: number;
  readonly keepAliveTimeout: number;
  readonly headersTimeout: number;
  readonly requestTimeout: number;
  close(): Promise<void>;
}

export interface ResolvedServerTimeouts {
  readonly keepAliveTimeout: number;
  readonly headersTimeout: number;
  readonly requestTimeout: number;
}

/** Validates and resolves Node HTTP server timeout settings fail-closed before binding any socket. */
export function resolveServerTimeouts(
  options: NodeServerHardeningOptions = {},
): ResolvedServerTimeouts {
  const keepAliveTimeout = options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  const headersTimeout =
    options.headersTimeoutMs ?? Math.max(keepAliveTimeout + 1_000, DEFAULT_HEADERS_TIMEOUT_MS);
  const requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (
    !Number.isInteger(keepAliveTimeout) ||
    keepAliveTimeout < 1_000 ||
    keepAliveTimeout > 300_000
  ) {
    throw new Error("Invalid keepAliveTimeoutMs");
  }
  if (
    !Number.isInteger(headersTimeout) ||
    headersTimeout <= keepAliveTimeout ||
    headersTimeout > 310_000
  ) {
    throw new Error("Invalid headersTimeoutMs");
  }
  if (!Number.isInteger(requestTimeout) || requestTimeout < 1_000 || requestTimeout > 300_000) {
    throw new Error("Invalid requestTimeoutMs");
  }
  return { keepAliveTimeout, headersTimeout, requestTimeout };
}

/**
 * Applies Archway Console HTTP keep-alive and header timeout defaults
 * (`keepAliveTimeout = 65_000`, `headersTimeout = 66_000`, `requestTimeout = 30_000`) to avoid
 * upstream proxy / ALB 502 races.
 */
export function hardenNodeHttpServer<
  T extends Pick<HttpServer, "keepAliveTimeout" | "headersTimeout" | "requestTimeout">,
>(server: T, options: NodeServerHardeningOptions = {}): T {
  const timeouts = resolveServerTimeouts(options);
  server.keepAliveTimeout = timeouts.keepAliveTimeout;
  server.headersTimeout = timeouts.headersTimeout;
  server.requestTimeout = timeouts.requestTimeout;
  return server;
}

/** Serves the app on Node 24's HTTP server with keep-alive hardening. Resolves once it is listening. */
export function serveApi(
  app: Hono,
  options: { readonly port: number; readonly hostname: string } & NodeServerHardeningOptions,
): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    // Validate timeout bounds before calling serve() so invalid options never bind or leak a socket.
    const timeouts = resolveServerTimeouts(options);
    const server = serve(
      { fetch: app.fetch, port: options.port, hostname: options.hostname },
      (info: AddressInfo) => {
        const httpServer = server as HttpServer;
        resolve({
          port: info.port,
          keepAliveTimeout: httpServer.keepAliveTimeout,
          headersTimeout: httpServer.headersTimeout,
          requestTimeout: httpServer.requestTimeout,
          close: () =>
            new Promise<void>((done, fail) => {
              server.close((error) => (error ? fail(error) : done()));
            }),
        });
      },
    );
    hardenNodeHttpServer(server as HttpServer, {
      keepAliveTimeoutMs: timeouts.keepAliveTimeout,
      headersTimeoutMs: timeouts.headersTimeout,
      requestTimeoutMs: timeouts.requestTimeout,
    });
    // A port in use or a bad hostname fails the start instead of leaving the caller waiting forever.
    server.once("error", reject);
  });
}
