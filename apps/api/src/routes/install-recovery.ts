import { createHash } from "node:crypto";

const styles = `
:root {color-scheme:light dark; font:14px/1.5 system-ui,sans-serif}
body {margin:0; color:light-dark(#1c1917,#fafaf9)}
h1 {margin:0; padding:16px 28px; font-size:18px; border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent)}
main {max-width:32rem; margin:clamp(64px,12vh,144px) auto; padding:0 20px; text-align:center}
svg {padding:12px; border-radius:8px; background:color-mix(in srgb,CanvasText 5%,transparent)}
h2 {margin:14px 0 4px; font-size:15px; font-weight:600}
p {margin:0; color:color-mix(in srgb,CanvasText 75%,Canvas)}
a {display:inline-block; margin-top:18px; border:1px solid color-mix(in srgb,CanvasText 20%,transparent); border-radius:6px; color:inherit; text-decoration:none; padding:6px 12px; font:500 13px/18px system-ui,sans-serif}
a:hover {text-decoration:underline}`;
const styleHash = createHash("sha256").update(styles).digest("base64");

// The callback URL and response may contain sensitive values. Never interpolate either into markup.
const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Install Convert</title><style>${styles}</style></head>
<body><h1>Install Convert</h1>
<main>
<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" fill="none"><path d="M12 3 2 21h20zM12 9v5m0 2v2"/></svg>
<h2>Convert could not be installed</h2>
<p>Start the installation again in Shopify Admin.</p>
<a href="https://admin.shopify.com/" rel="noreferrer">Return to Shopify Admin</a>
</main></body></html>`;

/** Only replace JSON failures on browser page loads. Preserve refusals and all API responses. */
export function installRecovery(request: Request, result: Response) {
  if (
    request.method !== "GET" ||
    request.headers.get("sec-fetch-dest") !== "document" ||
    !request.headers.get("accept")?.includes("text/html") ||
    !result.headers.get("content-type")?.startsWith("application/json") ||
    ![400, 401, 403, 502].includes(result.status)
  )
    return result;
  const headers = new Headers(result.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set(
    "content-security-policy",
    `default-src 'none'; style-src 'sha256-${styleHash}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  );
  return new Response(page, { status: result.status, headers });
}
