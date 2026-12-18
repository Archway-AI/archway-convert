import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createConsoleOidcResolver,
  pinnedJwksFetch,
  type HttpsTransport,
} from "../src/console-oidc.ts";

const PUBLIC_ADDRESS = [{ address: "93.184.216.34", family: 4 }] as const;
const URL_UNDER_TEST = "https://issuer.example/.well-known/jwks.json";

interface FakeTransport {
  readonly transport: HttpsTransport;
  readonly request: { destroy: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  /** Settles once the pinned client has issued its request. */
  respond(status: number, headers: Record<string, string>): PassThrough;
}

function fakeTransport(): FakeTransport {
  const request = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn() });
  let onResponse: ((response: IncomingMessage) => void) | undefined;
  const transport: HttpsTransport = (_options, callback) => {
    onResponse = callback;
    return request as unknown as ClientRequest;
  };
  return {
    transport,
    request,
    respond(statusCode, headers) {
      const response = Object.assign(new PassThrough(), { statusCode, headers });
      onResponse!(response as unknown as IncomingMessage);
      return response;
    },
  };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const resolvePublic = async () => PUBLIC_ADDRESS;

describe("DNS-pinned JWKS transport", () => {
  it("forwards the upstream content-length and content-type", async () => {
    const fake = fakeTransport();
    const pending = pinnedJwksFetch(resolvePublic, fake.transport)(URL_UNDER_TEST);
    await vi.waitFor(() => expect(fake.request.end).toHaveBeenCalled());
    fake.respond(200, { "content-length": "42", "content-type": "application/json" });
    const response = await pending;
    expect(response.headers.get("content-length")).toBe("42");
    expect(response.headers.get("content-type")).toBe("application/json");
  });

  it("refuses an oversized declared length before reading any of the body", async () => {
    const fake = fakeTransport();
    const resolver = createConsoleOidcResolver(
      {
        issuer: "https://issuer.example",
        audience: "https://console.example",
        clientId: "console",
        bindings: new Map(),
      },
      { fetchJwks: pinnedJwksFetch(resolvePublic, fake.transport) },
    );
    const token = `${b64({ alg: "RS256", kid: "k" })}.${b64({ sub: "s" })}.${b64("signature")}`;
    const verdict = resolver(token);
    await vi.waitFor(() => expect(fake.request.end).toHaveBeenCalled());
    const upstream = fake.respond(200, { "content-length": String(10 * 1024 * 1024) });
    expect(upstream.destroyed).toBe(true);
    expect(upstream.listenerCount("data")).toBe(0);
    upstream.write("{");
    expect(await verdict).toEqual({
      kind: "denied",
      status: 503,
      error: "console_oidc_unavailable",
    });
  });

  it("aborts while DNS is still pending and releases its abort listener", async () => {
    const resolveHost = vi.fn(() => new Promise<never>(() => {}));
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const pending = pinnedJwksFetch(resolveHost, fakeTransport().transport)(URL_UNDER_TEST, {
      signal: controller.signal,
    });
    const outcome = expect(pending).rejects.toThrow();
    controller.abort();
    await outcome;
    expect(resolveHost).toHaveBeenCalledOnce();
    // The abort listener fires once and is dropped with `{ once: true }`; no extra listener is left behind.
    expect(removeListener).not.toHaveBeenCalledWith("abort", expect.anything());
  });

  it("removes its abort listener once DNS answers", async () => {
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const fake = fakeTransport();
    const pending = pinnedJwksFetch(resolvePublic, fake.transport)(URL_UNDER_TEST, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fake.request.end).toHaveBeenCalled());
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
    fake.respond(200, {});
    await pending;
  });

  it("never resolves DNS for a signal that is already aborted", async () => {
    const resolveHost = vi.fn(resolvePublic);
    await expect(
      pinnedJwksFetch(resolveHost, fakeTransport().transport)(URL_UNDER_TEST, {
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it("destroys the request and response when the deadline passes mid-stream", async () => {
    const fake = fakeTransport();
    const controller = new AbortController();
    const pending = pinnedJwksFetch(resolvePublic, fake.transport)(URL_UNDER_TEST, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fake.request.end).toHaveBeenCalled());
    const upstream = fake.respond(200, {});
    const reader = (await pending).body!.getReader();
    upstream.write("{");
    expect((await reader.read()).done).toBe(false);
    controller.abort();
    expect(fake.request.destroy).toHaveBeenCalled();
    expect(upstream.destroyed).toBe(true);
    await expect(reader.read()).rejects.toThrow();
  });

  it("refuses a resolver answer that includes a non-public address", async () => {
    const fake = fakeTransport();
    await expect(
      pinnedJwksFetch(
        async () => [...PUBLIC_ADDRESS, { address: "10.0.0.5", family: 4 }],
        fake.transport,
      )(URL_UNDER_TEST),
    ).rejects.toThrow();
    expect(fake.request.end).not.toHaveBeenCalled();
  });
});
