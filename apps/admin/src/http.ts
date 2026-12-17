export const MAX_CONFIG_BODY_BYTES = 1024 * 1024;

const describeLimit = (limit: number) =>
  limit % (1024 * 1024) === 0
    ? `${limit / (1024 * 1024)} MiB`
    : limit % 1024 === 0
      ? `${limit / 1024} KiB`
      : `${limit} bytes`;

export const tooLarge = (limit = MAX_CONFIG_BODY_BYTES, headers?: HeadersInit) =>
  Response.json(
    { error: `Request body exceeds ${describeLimit(limit)} limit.` },
    { status: 413, ...(headers ? { headers } : {}) },
  );

type Body = { ok: true; value: unknown } | { ok: false; response: Response };

/**
 * Reads at most `limit` bytes, so neither a declared nor a chunked body can exhaust memory.
 * `headers` are attached to the 400/413 error responses (for example `cache-control`).
 */
export async function readJsonBodyWithLimit(
  request: Request | Response,
  limit = MAX_CONFIG_BODY_BYTES,
  headers?: HeadersInit,
): Promise<Body> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > limit) return { ok: false, response: tooLarge(limit, headers) };
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      size += read.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return { ok: false, response: tooLarge(limit, headers) };
      }
      chunks.push(read.value);
    }
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) };
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "Enter valid JSON." },
        { status: 400, ...(headers ? { headers } : {}) },
      ),
    };
  }
}

/** The origin the browser sees, behind the Archway Console gateway or any reverse proxy. */
function expectedOrigin(request: Request) {
  const configured = process.env.CONVERT_ADMIN_ORIGIN;
  if (configured && URL.canParse(configured)) return new URL(configured).origin;
  const url = new URL(request.url);
  const rawHost = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const host = rawHost?.split(",")[0]?.trim();
  if (!host) return url.origin;
  const rawProto = request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1);
  const proto = rawProto.split(",")[0]?.trim() || url.protocol.slice(0, -1);
  return `${proto}://${host}`;
}

export function crossOrigin(request: Request) {
  const origin = request.headers.get("origin");
  return (
    request.headers.get("sec-fetch-site") === "cross-site" ||
    (origin !== null && origin !== expectedOrigin(request))
  );
}

/** The user-scoped token the gateway attached, if it is exactly one bearer credential. */
export function gatewayAuthorization(headers: Headers) {
  const value = headers.get("authorization");
  return value && /^Bearer \S+$/.test(value) ? value : null;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ipv4Private([a, b]: number[]) {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168)
  );
}

/** Defense in depth against SSRF: reject loopback, link-local, metadata, CGNAT, and private literals. */
export function privateHost(hostname: string) {
  const normalized = hostname.replace(/\.+$/, "").toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(normalized))
    return ipv4Private(normalized.split(".").map(Number));
  if (!normalized.startsWith("[")) return false;
  const ip = normalized.slice(1, -1);
  // Reject dotted IPv4-embedded IPv6 forms (e.g. [::127.0.0.1], [::ffff:0:127.0.0.1], [64:ff9b::169.254.169.254]).
  const embeddedV4 = ip.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (embeddedV4 && ipv4Private(embeddedV4[1]!.split(".").map(Number))) return true;
  // URL parser canonicalizes IPv4-mapped/NAT64 IPv6 literals to two trailing 16-bit hex groups.
  const mapped = ip.match(/^(?:::ffff(?::0)?|::|64:ff9b::):?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
    if (ipv4Private([high >> 8, high & 255, low >> 8, low & 255])) return true;
  }
  return (
    ip === "::" ||
    ip === "::1" ||
    ip.startsWith("64:ff9b:") ||
    /^fe[89ab]/.test(ip) ||
    /^f[cd]/.test(ip)
  );
}

export function trustedEndpoint(value: string | undefined) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  const trusted =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !privateHost(url.hostname);
  return trusted ? url.href : null;
}
