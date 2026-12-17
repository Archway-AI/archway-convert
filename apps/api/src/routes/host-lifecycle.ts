import { Hono } from "hono";

/** The structural shape of the host-kit OAuth handler this route delegates to. */
export interface HostOAuthHandler {
  readonly start: (request: Request) => Promise<Response>;
  readonly callback: (request: Request) => Promise<Response>;
}

export interface HostLifecycleDeps {
  /** Unset means OAuth is not configured for this deployment: the routes fail closed with 404. */
  readonly oauthHandler?: HostOAuthHandler | undefined;
}

const NO_STORE = "private, no-store";

// Rebuilt so a handler's immutable redirect headers can still take `cache-control`. Set-Cookie lines survive.
const noStore = (res: Response): Response => {
  const headers = new Headers(res.headers);
  headers.set("cache-control", NO_STORE);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

/** Thin install/OAuth routes. All OAuth validation (state, HMAC, shop) lives in the injected handler. */
export function hostLifecycleRoutes(deps: HostLifecycleDeps): Hono {
  const app = new Hono();
  const handler = deps.oauthHandler;

  const delegate = (name: keyof HostOAuthHandler) => async (c: { req: { raw: Request } }) =>
    noStore(
      handler === undefined
        ? Response.json({ error: "not_found" }, { status: 404 })
        : await handler[name](c.req.raw),
    );

  app.get("/oauth/start", delegate("start"));
  app.get("/oauth/callback", delegate("callback"));
  return app;
}
