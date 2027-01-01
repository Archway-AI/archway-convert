// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StoreMismatchMessage } from "../src/app/access-state";
import { ConfigActivityView, ConfigView } from "../src/app/config/view";
import RouteError from "../src/app/error";
import LoadingExperiments from "../src/app/experiments/loading";
import { useConsoleFrame } from "../src/app/console-frame";
import { ConvertShell } from "../src/app/shell";
import { PageHeader } from "../src/page-header";
import { ReportError } from "../src/report-error";

// These recovery screens never load a profile, review changes or mount the editor.
vi.mock("../src/plan", () => ({ review: vi.fn() }));
vi.mock("@archwayai/convert-config", () => ({ serializeCanonicalProfile: vi.fn() }));
vi.mock("../src/app/config/editor", () => ({ default: () => null }));

vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("../src/app/console-frame", () => ({ useConsoleFrame: vi.fn() }));

const home = "https://console.invalid";
const start =
  "/auth/start?returnTo=" + encodeURIComponent("/experiments?days=90&org_id=org&store_id=south");
const linked = (
  <ReportError
    title="Experiments"
    error="store_selection_required"
    consoleUrl={home}
    signInPath={start}
  />
);
const signIn = <ReportError title="Experiments" status={401} consoleUrl={home} />;
const account = '[aria-label="Account, Store operator"]';

function frame(child: ReactNode) {
  return (
    <ConvertShell
      reportingConfigured
      workspaceConfigured
      consoleSignIn
      browserSignIn
      consoleUrl={home}
    >
      {child}
    </ConvertShell>
  );
}

function mount() {
  const container = document.createElement("div");
  const root = createRoot(container);
  return {
    container,
    show: (child: ReactNode) => act(async () => root.render(frame(child))),
    close: () => act(() => root.unmount()),
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/experiments");
  vi.mocked(useConsoleFrame).mockReturnValue("loading");
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function checkPrompt(container: HTMLElement) {
  expect(container.querySelector(account)).toBeNull();
  expect(container.querySelector(".aui-frame__search")).toBeNull();
  expect(container.textContent).not.toMatch(
    /Console is not answering|You can keep working here|Sign out/,
  );
  const shortcut = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true });
  act(() => {
    window.dispatchEvent(shortcut);
  });
  expect(shortcut.defaultPrevented).toBe(false);
}

it("keeps the named store sign-in separate from a pending or unavailable menu", async () => {
  const html = renderToStaticMarkup(frame(linked));
  expect(html).toContain("Sign in to open this store");
  expect(html).not.toContain("Account, Store operator");
  const { container, show, close } = mount();
  try {
    await show(linked);
    checkPrompt(container);
    vi.mocked(useConsoleFrame).mockReturnValue("unavailable");
    await show(linked);
    checkPrompt(container);
    expect(container.querySelector('.session-expired [role="alert"]')?.textContent).toContain(
      "Convert needs a connected store",
    );
    const links = container.querySelectorAll(".session-expired a");
    expect(Array.from(links, (link) => link.getAttribute("href"))).toEqual([start, home]);
    expect(container.textContent).not.toContain("Your session expired");
  } finally {
    close();
  }
});

it("withholds tools on first sign-in and after expiry and restores them on a live page", async () => {
  vi.mocked(useConsoleFrame).mockReturnValue("unavailable");
  const { container, show, close } = mount();
  const live = <PageHeader title="Experiments" sample={false} />;
  try {
    await show(signIn);
    checkPrompt(container);
    expect(container.textContent).not.toContain("Your session expired");
    expect(container.querySelector(".session-expired a")?.getAttribute("href")).toBe(home);
    await show(live);
    expect(container.querySelector(account)).not.toBeNull();
    await show(signIn);
    checkPrompt(container);
    expect(container.textContent).toContain("Your session expired. Sign in to continue.");
    await show(live);
    expect(container.querySelector(account)).not.toBeNull();
    expect(container.querySelector(".aui-frame__search")).not.toBeNull();
  } finally {
    close();
  }
});

it("keeps the account action on a verified store mismatch even while the menu loads", async () => {
  const { container, show, close } = mount();
  try {
    document.body.append(container);
    await show(linked);
    await show(
      <ReportError
        title="Experiments"
        error="store_selection_required"
        message={<StoreMismatchMessage />}
        consoleUrl={home}
      />,
    );
    expect(container.textContent).toContain("Open the account menu and choose Sign out");
    expect(container.querySelector(".session-expired")).toBeNull();
    const button = container.querySelector<HTMLButtonElement>(account)!;
    expect(button).not.toBeNull();
    await act(async () => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      button.click();
    });
    expect(container.querySelector('[role="menu"]')?.textContent).toContain("Sign out");
  } finally {
    close();
  }
});

it("keeps Shopify recovery and incomplete store choices separate from standalone sign-in", async () => {
  const { container, show, close } = mount();
  try {
    await show(<ReportError title="Experiments" status={401} surface="shopify" />);
    expect(container.textContent).toContain("Reload Convert from Shopify Admin");
    expect(container.querySelector(".session-expired")).toBeNull();
    await show(
      <ReportError title="Experiments" error="store_selection_required" consoleUrl={home} />,
    );
    expect(container.textContent).toContain("Choose a store in Archway Console");
    expect(container.textContent).not.toContain("Continue with Archway");
  } finally {
    close();
  }
});

const missingStore = {
  source: "unavailable",
  error: "store_selection_required",
  status: 403,
  notice: "Select a store in Archway Console to load the live profile.",
  applyEnabled: false,
} as const;

const recoveryPages = [
  ["/config", <ConfigView baseline={missingStore} />, missingStore.notice],
  [
    "/config?view=transfer",
    <ConfigView initialView="transfer" baseline={missingStore} />,
    missingStore.notice,
  ],
  [
    "/config?view=activity",
    <ConfigActivityView audit={{ source: "error", status: 403, error: "forbidden" }} />,
    "Your account does not have permission",
  ],
  [
    "/experiments",
    <RouteError error={new Error("fixture")} reset={vi.fn()} />,
    "Could not load this page",
  ],
] as const;

for (const menu of ["loading", "unavailable"] as const) {
  it.each(recoveryPages)(
    "restores recovery on %s with Console " + menu,
    async (path, page, notice) => {
      window.history.replaceState(null, "", path);
      vi.mocked(useConsoleFrame).mockReturnValue(menu);
      const { container, show, close } = mount();
      try {
        document.body.append(container);
        await show(page);
        expect(container.textContent).toContain(notice);
        expect(container.textContent).toContain("Try again");
        expect(container.querySelector(".aui-frame__search")).not.toBeNull();
        const button = container.querySelector<HTMLButtonElement>(account)!;
        expect(button).not.toBeNull();
        await act(async () => {
          button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
          button.click();
        });
        const actions = container.querySelector('[role="menu"]');
        expect(actions?.textContent).toContain("Sign out");
        expect(actions?.querySelector('a[href="https://console.invalid"]')?.textContent).toContain(
          "Archway Console",
        );
      } finally {
        close();
      }
    },
  );
}

it("restores recovery on sample without claiming a previous live session", async () => {
  vi.mocked(useConsoleFrame).mockReturnValue("unavailable");
  const { container, show, close } = mount();
  try {
    await show(<PageHeader title="Experiments" sample />);
    expect(container.querySelector(account)).not.toBeNull();
    await show(signIn);
    checkPrompt(container);
    expect(container.textContent).not.toContain("Your session expired");
  } finally {
    close();
  }
});

it("does not count Experiments loading as a live session before sign-in", async () => {
  vi.mocked(useConsoleFrame).mockReturnValue("unavailable");
  const { container, show, close } = mount();
  try {
    await show(<LoadingExperiments />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelector(account)).toBeNull();
    expect(container.querySelector(".aui-frame__search")).toBeNull();
    await show(signIn);
    checkPrompt(container);
    expect(container.textContent).not.toContain("Your session expired");
  } finally {
    close();
  }
});

it.each([
  [
    "/config",
    <ConfigView
      baseline={{
        ...missingStore,
        error: "unauthorized",
        status: 401,
        notice: "The live profile is unavailable.",
      }}
    />,
  ],
  [
    "/config?view=activity",
    <ConfigActivityView audit={{ source: "error", error: "unauthorized", status: 401 }} />,
  ],
] as const)(
  "keeps explicit sign-in warnings on %s free of account controls",
  async (path, page) => {
    window.history.replaceState(null, "", path);
    vi.mocked(useConsoleFrame).mockReturnValue("unavailable");
    const { container, show, close } = mount();
    try {
      await show(page);
      checkPrompt(container);
      expect(container.textContent).toContain("Try again");
      expect(container.textContent).toContain("Sign in through Archway Console");
      expect(container.querySelector('a[href="https://console.invalid"]')?.textContent).toContain(
        "Open Archway Console",
      );
    } finally {
      close();
    }
  },
);
