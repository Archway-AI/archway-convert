import { expect, it, vi } from "vitest";
import { hostLifecycleRoutes } from "../src/routes/host-lifecycle.ts";

const path = "/oauth/callback?shop=untrusted.example&error=untrusted";
const headers = { accept: "text/html,application/xhtml+xml", "sec-fetch-dest": "document" };

it.each([400, 401, 403, 502])(
  "helps browser visitors recover from installation failure %i without replaying it",
  async (status) => {
    const start = vi.fn();
    const callback = vi.fn(async () => Response.json({ error: "untrusted" }, { status }));
    const clear = vi.fn();
    const app = hostLifecycleRoutes({ oauthHandler: { start, callback } }, { clear });
    const response = await app.request(path, { headers });
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const page = await response.text();
    expect(page).toContain("Convert could not be installed");
    expect(page).toContain('href="https://admin.shopify.com/"');
    expect(page).not.toMatch(/untrusted|oauth\/start|<script/i);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(await (await app.request(path)).json()).toEqual({ error: "untrusted" });
  },
);

it("keeps unconfigured, refused methods and successful redirects intact", async () => {
  const app = hostLifecycleRoutes({
    oauthHandler: {
      start: vi.fn(),
      callback: async () => Response.redirect("https://shop.example/", 302),
    },
  });
  const response = await app.request(path, { headers });
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("https://shop.example/");
  expect((await app.request(path, { headers, method: "HEAD" })).status).toBe(405);
  expect((await hostLifecycleRoutes({}).request(path, { headers })).status).toBe(404);
});
