const TOKEN = /^[A-Za-z0-9_.-]{1,8192}$/;

type AppBridgeWindow = { shopify?: { idToken?: () => Promise<string> } };

/** Prefixes a root-relative API path with the subpath mount, if any. */
export function adminApiPath(path: string): string {
  const basePath = process.env.NEXT_PUBLIC_CONVERT_BASE_PATH ?? "";
  return path.startsWith("/") && !path.startsWith("//") ? basePath + path : path;
}

/** Whether this page runs inside Shopify Admin with App Bridge able to mint session tokens. */
export function hasAppBridge(): boolean {
  if (typeof window === "undefined") return false;
  return typeof (window as unknown as AppBridgeWindow).shopify?.idToken === "function";
}

/** A Shopify session token from App Bridge, or undefined outside Shopify Admin or on failure. */
async function appBridgeToken(): Promise<string | undefined> {
  if (typeof window === "undefined") return undefined;
  const idToken = (window as unknown as AppBridgeWindow).shopify?.idToken;
  if (typeof idToken !== "function") return undefined;
  try {
    const token: unknown = await idToken();
    return typeof token === "string" && TOKEN.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetches an admin API route under the subpath mount. Inside Shopify Admin it sends the App Bridge
 * session token as a bearer credential and omits cookies, so the server never sees both.
 */
export async function adminFetch(path: string, init?: RequestInit): Promise<Response> {
  const url = adminApiPath(path);
  const token = await appBridgeToken();
  if (!token) return fetch(url, { ...init, credentials: init?.credentials ?? "same-origin" });
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${token}`);
  return fetch(url, { ...init, headers, credentials: "omit" });
}
