export const MAX_CONFIG_BODY_BYTES = 1024 * 1024;

export const tooLarge = () =>
  Response.json({ error: "Request body exceeds 1 MiB limit." }, { status: 413 });

type Body = { ok: true; value: unknown } | { ok: false; response: Response };

/** Reads at most `limit` bytes, so neither a declared nor a chunked body can exhaust memory. */
export async function readJsonBodyWithLimit(
  request: Request,
  limit = MAX_CONFIG_BODY_BYTES,
): Promise<Body> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > limit) return { ok: false, response: tooLarge() };
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      size += read.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return { ok: false, response: tooLarge() };
      }
      chunks.push(read.value);
    }
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) };
  } catch {
    return { ok: false, response: Response.json({ error: "Enter valid JSON." }, { status: 400 }) };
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
