// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/rulesets" }));

import { ConfigActivityView } from "../src/app/config/config-views";
import { useWorkspaceDraft } from "../src/app/draft-store";
import { ConvertShell } from "../src/app/shell";
import { sample } from "../src/sample";

const ALPHA = "11111111-1111-4111-8111-111111111111";
const BETA = "22222222-2222-4222-8222-222222222222";
const organizations: Record<string, string> = { [ALPHA]: "Alpha Group", [BETA]: "Beta Group" };

const frameFor = (tenantId: string) => ({
  schema: "archway.console-frame.v1",
  org: { id: `org_${tenantId}`, name: organizations[tenantId], role: "owner" },
  otherOrgs: [],
  apps: [],
  stores: [],
  attention: { total: 0, byApp: {}, incomplete: [] },
  links: {
    home: "/",
    stores: "/stores",
    attention: "/",
    people: null,
    orgSettings: "/settings",
    mySettings: "/settings",
  },
});

/** A page as Convert's are: it registers the store whose data it shows. */
function Page({ tenantId }: { tenantId: string }) {
  useWorkspaceDraft(
    {
      source: "live",
      tenantId,
      version: 1,
      digest: "d".repeat(64),
      profile: sample,
      applyEnabled: false,
    },
    false,
  );
  return <p>page</p>;
}

afterEach(() => vi.unstubAllGlobals());

it("never names one organization over another store's page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  /** The store that the one session cookie is for. Another tab changes it. */
  let signedIn = ALPHA;
  const waiting: (() => void)[] = [];
  const read = vi.fn(async () => {
    const tenantId = signedIn;
    await new Promise<void>((resolve) => waiting.push(resolve));
    return Response.json({
      frame: frameFor(tenantId),
      consoleUrl: "https://console.example.test",
      tenantId,
    });
  });
  vi.stubGlobal("fetch", read);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (page: string, tenantId: string) =>
    act(async () =>
      root.render(
        <ConvertShell reportingConfigured workspaceConfigured consoleSignIn>
          <Page key={page} tenantId={tenantId} />
        </ConvertShell>,
      ),
    );
  const answer = () => act(async () => waiting.splice(0).forEach((resolve) => resolve()));
  try {
    await show("rulesets", ALPHA);
    await answer();
    expect(container.textContent).toContain("Alpha Group");

    await show("blocks", ALPHA);
    expect(container.textContent).toContain("Alpha Group");
    expect(read).toHaveBeenCalledTimes(1);

    signedIn = BETA;
    await show("promos", BETA);
    expect(container.textContent).not.toContain("Alpha Group");
    await answer();
    expect(container.textContent).toContain("Beta Group");
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("reads again for a view that shows a store and edits nothing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let signedIn = ALPHA;
  vi.stubGlobal("fetch", async () =>
    Response.json({
      frame: frameFor(signedIn),
      consoleUrl: "https://console.example.test",
      tenantId: signedIn,
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (children: ReactNode) =>
    act(async () =>
      root.render(
        <ConvertShell reportingConfigured workspaceConfigured consoleSignIn>
          {children}
        </ConvertShell>,
      ),
    );
  try {
    await show(<Page tenantId={ALPHA} />);
    expect(container.textContent).toContain("Alpha Group");

    // Another tab signed in to Beta, and this one goes to the publish history. Only the history loads.
    signedIn = BETA;
    await show(<ConfigActivityView audit={{ source: "live", tenantId: BETA, entries: [] }} />);
    expect(container.textContent).not.toContain("Alpha Group");
    expect(container.textContent).toContain("Beta Group");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
