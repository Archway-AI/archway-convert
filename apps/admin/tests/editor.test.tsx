import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { computeProfileDigest, serializeCanonicalProfile } from "@archwayai/convert-config";
import { ConfigView } from "../src/app/config/view";
import { isLocked, submitApply, submitPlan } from "../src/app/config/model";
import { review } from "../src/plan";
import { sample } from "../src/sample";

afterEach(() => vi.unstubAllGlobals());

const digest = "b".repeat(64);
const next = "c".repeat(64);
const text = serializeCanonicalProfile(sample);

function respond(body: unknown, status = 200) {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status }));
  vi.stubGlobal("fetch", send);
  return send;
}

it("applies against the tracked version and digest with same-origin credentials", async () => {
  const send = respond({ applied: true, noOp: false, dryRun: false, version: 8, digest: next });
  const outcome = await submitApply(text, { version: 7, digest });
  const [url, init] = send.mock.calls[0]!;
  expect(url).toBe("/api/config/apply");
  expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
  expect(JSON.parse(String(init?.body))).toEqual({
    profile: JSON.parse(text),
    expectedVersion: 7,
    expectedDigest: digest,
  });
  expect(outcome).toEqual({
    ok: true,
    tracked: { version: 8, digest: next },
    message: "Changes applied. Version 8 is live.",
  });
});

it("tracks a no-op apply without inventing a new version", async () => {
  respond({ applied: false, noOp: true, dryRun: false, version: 7, digest });
  expect(await submitApply(text, { version: 7, digest })).toEqual({
    ok: true,
    tracked: { version: 7, digest },
    message: "No changes to apply. Version 7 is current.",
  });
});

it("explains how to sign in, conflicts and outages", async () => {
  respond({ error: "Sign in to apply changes." }, 401);
  expect(await submitApply(text, { version: 7, digest })).toEqual({
    ok: false,
    message: "Sign in through the Archway Console gateway to apply changes.",
  });
  const conflict = "Configuration changed since this draft was loaded. Refresh and review again.";
  respond({ error: conflict }, 409);
  expect(await submitApply(text, { version: 7, digest })).toEqual({ ok: false, message: conflict });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline")));
  expect(await submitApply(text, { version: 7, digest })).toEqual({
    ok: false,
    message: "Unable to confirm changes. Check the current profile before retrying.",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>", { status: 502 })),
  );
  expect(await submitApply(text, { version: 7, digest })).toMatchObject({ ok: false });
});

it("plans with same-origin credentials", async () => {
  const plan = review(sample);
  const send = respond(plan);
  expect(await submitPlan(text, new AbortController().signal)).toEqual({ ok: true, plan });
  expect(send.mock.calls[0]![1]).toMatchObject({ method: "POST", credentials: "same-origin" });
});

it("keeps the editor unlocked once an apply settles", () => {
  expect(isLocked({ status: "applying" })).toBe(true);
  expect(isLocked({ status: "applied", message: "Changes applied." })).toBe(false);
  expect(isLocked({ status: "error", message: "Conflict" })).toBe(false);
});

it("renders the sample baseline as a disabled preview", () => {
  const markup = renderToStaticMarkup(
    <ConfigView
      baseline={{
        source: "sample",
        version: 1,
        digest: computeProfileDigest(sample),
        profile: sample,
        applyEnabled: false,
        notice: "Sign in through the Archway Console gateway to load the live profile.",
      }}
    />,
  );
  expect(markup).toContain("<textarea");
  expect(markup).toContain("convert-profile.json");
  expect(markup).toContain("sample profile");
  expect(markup).toContain("Sign in through the Archway Console gateway");
  expect(markup).toContain(review(sample).desiredDigest);
  expect(markup).toMatch(/<button[^>]+disabled[^>]*>Apply<\/button>/);
  expect(markup).toMatch(/data-variant="secondary"[^>]*>Validate</);
  expect(markup).toMatch(/data-variant="primary"[^>]*>Dry-run plan</);
  expect(markup).toMatch(/<code class="digest">[a-f0-9]{64}<\/code>/);
});

it("renders the live baseline version", () => {
  const markup = renderToStaticMarkup(
    <ConfigView
      baseline={{ source: "live", version: 7, digest, profile: sample, applyEnabled: true }}
    />,
  );
  expect(markup).toContain("live profile at version 7");
  expect(markup).not.toContain("Apply is unavailable");
});
