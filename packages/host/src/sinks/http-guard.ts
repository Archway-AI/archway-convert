import { createHmac } from "node:crypto";
import { promises as dns } from "node:dns";
import type { IncomingMessage, ClientRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { Secret } from "@archwayai/host-kit";
import type { SinkDispatchResult } from "./types.ts";

export const DEFAULT_SINK_TIMEOUT_MS = 2000;
export const MAX_SINK_TIMEOUT_MS = 5000;
const MIN_SIGNING_KEY_BYTES = 32;

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export type HttpsRequestFn = (
  options: RequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

// --- address classification -------------------------------------------------------------------------------

function parseIPv4(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) {
      return null;
    }
    value = value * 256 + Number(part);
  }
  return value;
}

const IPV4_BLOCKED: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isBlockedIPv4(address: string): boolean {
  const value = parseIPv4(address);
  if (value === null) {
    return true;
  }
  return IPV4_BLOCKED.some(([base, bits]) => {
    const baseValue = parseIPv4(base) ?? 0;
    const size = 2 ** (32 - bits);
    return Math.floor(value / size) === Math.floor(baseValue / size);
  });
}

function parseIPv6(text: string): bigint | null {
  if (!isIP(text) || isIP(text) !== 6 || text.includes("%")) {
    return null;
  }
  let rest = text;
  const lastColon = rest.lastIndexOf(":");
  const tail = rest.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (v4 === null) {
      return null;
    }
    rest = `${rest.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] === "" || halves[0] === undefined ? [] : halves[0].split(":");
  const tailGroups = halves[1] === undefined || halves[1] === "" ? [] : halves[1].split(":");
  const fill = halves.length === 2 ? 8 - head.length - tailGroups.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...tailGroups];
  if (groups.length !== 8) {
    return null;
  }
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      return null;
    }
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function v6(prefix: string): bigint {
  return parseIPv6(prefix) ?? 0n;
}

function inV6Prefix(value: bigint, base: bigint, bits: number): boolean {
  const shift = BigInt(128 - bits);
  return value >> shift === base >> shift;
}

const IPV6_GLOBAL_UNICAST = v6("2000::");
// Non-global sub-ranges carved out of 2000::/3.
const IPV6_NON_GLOBAL: readonly (readonly [bigint, number])[] = [
  [v6("2001::"), 32],
  [v6("2001:2::"), 48],
  [v6("2001:10::"), 28],
  [v6("2001:20::"), 28],
  [v6("2001:db8::"), 32],
  [v6("2002::"), 16],
  [v6("3fff::"), 20],
];

/** Allowlist: only IANA Global Unicast 2000::/3 minus the non-global sub-ranges is public. */
export function isBlockedIPv6(address: string): boolean {
  const value = parseIPv6(address);
  if (value === null) {
    return true;
  }
  if (!inV6Prefix(value, IPV6_GLOBAL_UNICAST, 3)) {
    return true;
  }
  return IPV6_NON_GLOBAL.some(([base, bits]) => inV6Prefix(value, base, bits));
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return isBlockedIPv4(address);
  }
  if (family === 6) {
    return isBlockedIPv6(address);
  }
  return true;
}

// --- DNS pinning ------------------------------------------------------------------------------------------

/**
 * A `lookup` that can only ever answer with the pre-verified addresses. `callback` runs on a later tick, so a
 * synchronous `connect(2)` failure can never throw before the request's `error` listener is attached. With
 * `all: true` (happy-eyeballs) every verified address is offered, so an IPv4-only host still reaches an A record
 * when DNS lists AAAA first.
 */
export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const wanted =
      options.family === 4 || options.family === "IPv4"
        ? 4
        : options.family === 6 || options.family === "IPv6"
          ? 6
          : 0;
    const candidates = addresses.filter((entry) => wanted === 0 || entry.family === wanted);
    process.nextTick(() => {
      const first = candidates[0];
      if (first === undefined) {
        callback(Object.assign(new Error("no verified address"), { code: "ENOTFOUND" }), "", 0);
      } else if (options.all === true) {
        callback(
          null,
          candidates.map((entry) => ({ address: entry.address, family: entry.family })),
        );
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
}

const defaultResolver: HostResolver = async (hostname) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.flatMap((entry) =>
    entry.family === 4 || entry.family === 6
      ? [{ address: entry.address, family: entry.family } as const]
      : [],
  );
};

// --- client -----------------------------------------------------------------------------------------------

export function resolveDeadlineMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_SINK_TIMEOUT_MS;
  }
  return Math.min(Math.ceil(requested), MAX_SINK_TIMEOUT_MS);
}

export interface PinnedSinkClient {
  readonly sink: string;
  /** Never throws. */
  postJson(payload: unknown): Promise<SinkDispatchResult>;
}

export interface PinnedSinkClientOptions {
  readonly sink: string;
  readonly url: string;
  readonly signingSecret: Secret;
  /** Total deadline for DNS plus the request. Defaults to 2000 ms and is capped at 5000 ms. */
  readonly timeoutMs?: number | undefined;
  readonly resolve?: HostResolver | undefined;
  readonly request?: HttpsRequestFn | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export type SinkTransportOptions =
  | { readonly client: PinnedSinkClient }
  | (Omit<PinnedSinkClientOptions, "sink"> & { readonly client?: never });

export function sinkClientFor(sink: string, options: SinkTransportOptions): PinnedSinkClient {
  return options.client === undefined
    ? createPinnedSinkClient({ ...options, sink })
    : options.client;
}

function fail(sink: string, reason: string, status?: number): SinkDispatchResult {
  return status === undefined ? { ok: false, sink, reason } : { ok: false, sink, reason, status };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    const onAbort = (): void => {
      reject(new DOMException("aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error("dns_error"));
      },
    );
  });
}

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function parseSinkUrl(raw: string): URL | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 2048 ||
    CONTROL_CHARS_RE.test(raw)
  ) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
      return null;
    }
    const host = url.hostname
      .replace(/^\[|\]$/g, "")
      .toLowerCase()
      .replace(/\.+$/, "");
    if (host.length === 0 || host === "localhost" || host.endsWith(".localhost")) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function createPinnedSinkClient(options: PinnedSinkClientOptions): PinnedSinkClient {
  const { sink } = options;
  const secret = options.signingSecret.reveal();
  if (Buffer.byteLength(secret, "utf8") < MIN_SIGNING_KEY_BYTES) {
    throw new RangeError(`Sink "${sink}" signing secret must be at least 32 bytes`);
  }
  const resolveHost = options.resolve ?? defaultResolver;
  const send: HttpsRequestFn = options.request ?? httpsRequest;
  const nowMs = options.nowMs ?? Date.now;
  const deadlineMs = resolveDeadlineMs(options.timeoutMs);
  const url = parseSinkUrl(options.url);

  async function dispatch(payload: unknown, target: URL): Promise<SinkDispatchResult> {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      controller.abort();
    }, deadlineMs);
    try {
      const host = target.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
      const literal = isIP(host);
      const addresses: readonly ResolvedAddress[] =
        literal === 4 || literal === 6
          ? [{ address: host, family: literal }]
          : await abortable(resolveHost(host), signal);
      if (signal.aborted) {
        return fail(sink, "timeout");
      }
      if (addresses.length === 0) {
        return fail(sink, "dns_error");
      }
      if (addresses.some((entry) => isBlockedAddress(entry.address))) {
        return fail(sink, "blocked_address");
      }
      const body = JSON.stringify(payload);
      const timestamp = Math.floor(nowMs() / 1000).toString();
      const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
      return await post(target, host, literal !== 0, addresses, body, timestamp, signature, signal);
    } catch (error) {
      return signal.aborted || (error instanceof Error && error.name === "AbortError")
        ? fail(sink, "timeout")
        : fail(sink, "network_error");
    } finally {
      clearTimeout(timer);
    }
  }

  function post(
    target: URL,
    host: string,
    isLiteral: boolean,
    addresses: readonly ResolvedAddress[],
    body: string,
    timestamp: string,
    signature: string,
    signal: AbortSignal,
  ): Promise<SinkDispatchResult> {
    return new Promise<SinkDispatchResult>((resolve) => {
      let settled = false;
      const onError = (): void => {
        settle(signal.aborted ? fail(sink, "timeout") : fail(sink, "network_error"));
      };
      const settle = (result: SinkDispatchResult): void => {
        if (!settled) {
          settled = true;
          signal.removeEventListener("abort", onError);
          resolve(result);
        }
      };
      try {
        const req = send(
          {
            method: "POST",
            protocol: "https:",
            host,
            port: target.port === "" ? 443 : Number(target.port),
            path: `${target.pathname}${target.search}`,
            agent: false,
            rejectUnauthorized: true,
            ...(isLiteral ? {} : { servername: host }),
            lookup: createPinnedLookup(addresses),
            signal,
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
              "user-agent": "archway-convert-sink",
              "x-archway-timestamp": timestamp,
              "x-archway-signature": `sha256=${signature}`,
            },
          },
          (res) => {
            const status = res.statusCode ?? 0;
            // Never buffer an upstream body and never keep the socket.
            res.destroy();
            if (status >= 200 && status < 300) {
              settle({ ok: true, sink, status });
            } else if (status >= 300 && status < 400) {
              settle(fail(sink, "redirect_rejected", status));
            } else {
              settle(fail(sink, "http_error", status));
            }
          },
        );
        req.on("error", onError);
        signal.addEventListener("abort", onError, { once: true });
        req.end(body);
      } catch {
        settle(fail(sink, "network_error"));
      }
    });
  }

  return {
    sink,
    postJson(payload: unknown): Promise<SinkDispatchResult> {
      if (url === null) {
        return Promise.resolve(fail(sink, "invalid_url"));
      }
      return dispatch(payload, url).catch(() => fail(sink, "network_error"));
    },
  };
}
