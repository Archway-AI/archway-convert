// @vitest-environment happy-dom
import { act, useEffect, useState, type ReactNode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render, renderToString } from "react-dom/server";

const pathnameMock = vi.hoisted(() => vi.fn<() => string>(() => "/promos"));
vi.mock("next/navigation", () => ({ usePathname: pathnameMock }));

import Shell, { AppWorkspace, ConvertShell } from "../src/app/shell";
import {
  EmbeddedContext,
  WorkspaceLink,
  WorkspaceStateSync,
  htmlAttributeStore,
  isRouteActive,
  readQueryEmbedded,
  subscribeLocation,
} from "../src/app/workspace";
import { OffersTabs } from "../src/app/offers-tabs";
import RouteError from "../src/app/error";
import Loading from "../src/app/loading";
import { PageHeader } from "../src/page-header";
import { ReportError } from "../src/report-error";

const routeCount = (html: string) =>
  html.match(/<nav aria-label="Primary"[^>]*>(.*?)<\/nav>/)![1]!.match(/<a /g)!.length;

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

/** A minimal browser window: an EventTarget with a mutable location and a real-ish history. */
function fakeWindow(search = "") {
  const target = new EventTarget();
  const location = { search };
  const navigate = (url?: string | URL | null) => {
    if (url != null) location.search = new URL(String(url), "http://127.0.0.1").search;
  };
  const history = {
    pushState: vi.fn((_state: unknown, _unused: string, url?: string | URL | null) =>
      navigate(url),
    ),
    replaceState: vi.fn((_state: unknown, _unused: string, url?: string | URL | null) =>
      navigate(url),
    ),
  };
  const win = Object.assign(target, { location, history });
  vi.stubGlobal("window", win);
  return { win, location, history };
}

afterEach(() => {
  pathnameMock.mockImplementation(() => "/promos");
  vi.unstubAllGlobals();
});

it("renders the standalone shell with header-only utilities", () => {
  const html = render(
    <ConvertShell
      reportingConfigured={false}
      workspaceConfigured={false}
      consoleUrl="https://console.archwayai.com"
    >
      <p>page</p>
    </ConvertShell>,
  );
  expect(Shell).toBe(ConvertShell);
  expect(html).toContain("<aside");
  expect(routeCount(html)).toBe(7);
  expect(html).toContain('aria-label="Switch to dark mode"');
  expect(html).toContain('aria-label="Collapse sidebar"');
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain("Sample workspace");
  expect(html).toMatch(
    /<header[^>]*>.*href="https:\/\/console\.archwayai\.com" rel="noopener noreferrer">Archway Console/,
  );
  const main = html.slice(html.indexOf("<main"));
  expect(main).not.toContain("<button");
  expect(main).not.toContain("Archway Console");
});

it("omits the console link unless a validated URL is provided", () => {
  const html = render(
    <ConvertShell reportingConfigured workspaceConfigured>
      <p>page</p>
    </ConvertShell>,
  );
  expect(html).not.toContain("Archway Console");
  expect(html).toContain("Store workspace");
});

it("renders the env-embedded workspace without a sidebar and with clean links", () => {
  const html = render(
    <ConvertShell reportingConfigured={false} workspaceConfigured={false} envEmbedded>
      <WorkspaceLink href="/rulesets">Inspect offers</WorkspaceLink>
    </ConvertShell>,
  );
  expect(html).not.toContain("<aside");
  expect(html).toContain('data-embedded="true"');
  expect(html).toContain('<main id="main-content"');
  expect(routeCount(html)).toBe(7);
  expect(html).toContain('<a aria-current="page" href="/promos">');
  expect(html).toContain('href="/rulesets">Inspect offers</a>');
  expect(html).not.toContain("embedded=1");
  const main = html.slice(html.indexOf("<main"));
  expect(main).not.toContain("<button");
});

it("server-renders ?embedded=1 with no sidebar and query-preserving links", () => {
  const html = render(
    <ConvertShell reportingConfigured={false} workspaceConfigured={false} initialQueryEmbedded>
      <WorkspaceLink href="/rulesets">Inspect offers</WorkspaceLink>
      <WorkspaceLink href="/surveys#top">Survey</WorkspaceLink>
    </ConvertShell>,
  );
  expect(html).not.toContain("<aside");
  expect(html).toContain('data-embedded="true"');
  expect(html).toContain('<a aria-current="page" href="/promos?embedded=1">');
  expect(html).toContain('href="/config?embedded=1"');
  expect(html).toContain('href="/rulesets?embedded=1">Inspect offers</a>');
  expect(html).toContain('href="/surveys?embedded=1#top">Survey</a>');
});

it("keeps ?embedded=1 on the offers tabs", () => {
  const html = render(
    <ConvertShell reportingConfigured={false} workspaceConfigured={false} initialQueryEmbedded>
      <OffersTabs active="blocks" />
    </ConvertShell>,
  );
  expect(html).toContain('<a aria-current="page" href="/blocks?embedded=1">Placements</a>');
  expect(html).toContain('<a href="/rulesets?embedded=1">Rulesets</a>');
});

it("matches a route and the pages below it, and Overview only exactly", () => {
  expect(isRouteActive("/", "/")).toBe(true);
  expect(isRouteActive("/rulesets", "/")).toBe(false);
  expect(isRouteActive("/rulesets", "/rulesets")).toBe(true);
  expect(isRouteActive("/rulesets/pairings", "/rulesets")).toBe(true);
  expect(isRouteActive("/rulesets-old", "/rulesets")).toBe(false);
  pathnameMock.mockImplementation(() => "/rulesets/pairings");
  for (const envEmbedded of [false, true]) {
    const html = render(
      <ConvertShell reportingConfigured workspaceConfigured envEmbedded={envEmbedded}>
        <p>page</p>
      </ConvertShell>,
    );
    const current = html.match(/<a [^>]*aria-current="page"[^>]*>/g);
    expect(current).toHaveLength(1);
    expect(current![0]).toContain('href="/rulesets"');
    if (!envEmbedded) expect(html).toContain("<strong>Rulesets</strong>");
  }
});

describe("standalone <-> embedded toggles", () => {
  it("keeps the page mounted with its draft state across history-driven toggles", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.history.replaceState({}, "", "/promos");
    let mounts = 0;
    function Draft() {
      const [value, setValue] = useState("");
      useEffect(() => {
        mounts += 1;
      }, []);
      return <input aria-label="Draft" value={value} onChange={(e) => setValue(e.target.value)} />;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <ConvertShell reportingConfigured={false} workspaceConfigured={false}>
            <Draft />
          </ConvertShell>,
        ),
      );
      const draft = () => container.querySelector<HTMLInputElement>('input[aria-label="Draft"]')!;
      const firstInput = draft();
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(firstInput, "edited draft");
        firstInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.querySelectorAll("aside")).toHaveLength(1);

      const go = async (url: string) => {
        await act(async () => {
          window.history.pushState({}, "", url);
          await flush();
        });
      };
      for (const [url, embedded] of [
        ["/promos?embedded=1", true],
        ["/promos", false],
        ["/promos?embedded=1", true],
      ] as const) {
        await go(url);
        expect(container.querySelectorAll("aside")).toHaveLength(embedded ? 0 : 1);
        expect(container.querySelectorAll('[data-embedded="true"]')).toHaveLength(embedded ? 1 : 0);
        expect(container.querySelectorAll("main#main-content")).toHaveLength(1);
        expect(draft()).toBe(firstInput);
        expect(draft().value).toBe("edited draft");
        expect(mounts).toBe(1);
      }
      expect(container.querySelector("main button, main form")).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      window.history.replaceState({}, "", "/");
    }
  });
});

/** Server-renders a configured page, hydrates it, and fails on any hydration warning. */
async function hydrate(
  path: string,
  children: ReactNode,
  check: (container: HTMLElement, serverHtml: string, serverMain: Element) => void,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pathnameMock.mockReturnValue(path);
  window.history.replaceState({}, "", path);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const onRecoverableError = vi.fn();
  const page = (
    <ConvertShell reportingConfigured workspaceConfigured>
      {children}
    </ConvertShell>
  );
  const container = document.createElement("div");
  document.body.append(container);
  let root: ReturnType<typeof hydrateRoot> | undefined;
  try {
    const browserWindow = window;
    vi.stubGlobal("window", undefined); // render as the server does
    const html = renderToString(page);
    vi.stubGlobal("window", browserWindow);
    container.innerHTML = html;
    const serverMain = container.querySelector("main")!.firstElementChild!;
    await act(async () => {
      root = hydrateRoot(container, page, { onRecoverableError });
    });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    check(container, html, serverMain);
  } finally {
    await act(async () => root?.unmount());
    container.remove();
    consoleError.mockRestore();
    window.history.replaceState({}, "", "/");
  }
}

describe("workspace status hydration", () => {
  it.each([
    ["/", "Overview"],
    ["/surveys", "Surveys"],
    ["/promos", "Promos"],
  ])("never calls a failed %s live, before or after hydration", async (path, title) => {
    await hydrate(
      path,
      <ReportError title={title} error="store_selection_required" />,
      (container, serverHtml, serverMain) => {
        expect(serverHtml).toContain("Store workspace");
        expect(serverHtml).not.toContain("Live workspace");
        const header = container.querySelector("header")!.textContent;
        expect(header).toContain("Workspace unavailable");
        expect(container.textContent).not.toContain("Live workspace");
        expect(header).toContain("Convert / " + title);
        // Hydrated in place, not re-rendered on the client.
        expect(container.querySelector("main")!.firstElementChild).toBe(serverMain);
        expect(container.querySelector("h1")!.textContent).toBe(title);
        expect(container.querySelector('[role="alert"]')!.textContent).toBe(
          "Select a store in Archway Console to load this workspace.",
        );
      },
    );
  });

  it("calls a healthy page live once it has loaded", async () => {
    await hydrate(
      "/promos",
      <PageHeader title="Promos" sample={false} shopDomain="studio.example.com" />,
      (container, serverHtml) => {
        expect(serverHtml).toContain("Store workspace");
        expect(serverHtml).not.toContain("Live workspace");
        const header = container.querySelector("header")!.textContent;
        expect(header).toContain("Live workspace");
        expect(header).not.toContain("Store workspace");
      },
    );
  });
});

describe("mobile menu", () => {
  it("toggles, and closes on Escape, link clicks and navigation, there and back", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const draw = () =>
      act(() =>
        root.render(
          <ConvertShell reportingConfigured={false} workspaceConfigured={false}>
            <p>page</p>
          </ConvertShell>,
        ),
      );
    try {
      draw();
      const toggle = container.querySelector<HTMLButtonElement>("aside button")!;
      const nav = container.querySelector("#primary-nav")!;
      const state = () => [toggle.getAttribute("aria-expanded"), nav.hasAttribute("data-open")];
      const open = () => {
        act(() => toggle.click());
        expect(state()).toEqual(["true", true]);
      };
      expect(toggle.textContent).toBe("Menu");
      expect(toggle.getAttribute("aria-controls")).toBe("primary-nav");
      expect(nav.getAttribute("aria-label")).toBe("Primary");
      expect(state()).toEqual(["false", false]);

      open();
      act(() => toggle.click());
      expect(state()).toEqual(["false", false]);

      open();
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(state()).toEqual(["false", false]);
      expect(document.activeElement).toBe(toggle);

      open();
      const link = nav.querySelector<HTMLAnchorElement>('a[href="/promos"]')!;
      link.addEventListener("click", (event) => event.preventDefault());
      act(() => link.click());
      expect(state()).toEqual(["false", false]);

      open();
      pathnameMock.mockReturnValue("/blocks");
      draw();
      expect(state()).toEqual(["false", false]);
      pathnameMock.mockReturnValue("/promos");
      draw();
      expect(state()).toEqual(["false", false]); // returning to the route it was opened on
      expect(container.querySelector("main button")).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});

describe("workspace status", () => {
  it("follows the page state and resets when the page leaves", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const status = (page: ReactNode) => {
      act(() =>
        root.render(
          <ConvertShell reportingConfigured workspaceConfigured>
            {page}
          </ConvertShell>,
        ),
      );
      return container.querySelector(".workspace-status")!.textContent;
    };
    expect(status(<p>page</p>)).toBe("Store workspace");
    expect(status(<WorkspaceStateSync state="live" />)).toBe("Live workspace");
    expect(status(<ReportError title="Promos" status={502} />)).toBe("Workspace unavailable");
    expect(status(<WorkspaceStateSync state="sample" />)).toBe("Sample workspace");
    expect(status(<PageHeader title="Promos" sample />)).toBe("Sample workspace");
    expect(status(<PageHeader title="Promos" sample={false} />)).toBe("Live workspace");
    expect(status(<p>page</p>)).toBe("Store workspace");
    act(() => root.unmount());
  });
});

describe("recovery states", () => {
  it.each([
    ["store_selection_required", 403, "Select a store in Archway Console to load this workspace."],
    [
      "dual_credentials_rejected",
      401,
      "Your session sent conflicting credentials. Reload from Archway Console and try again.",
    ],
    [
      "unauthorized",
      401,
      "Your session expired. Sign in through Archway Console and refresh this page.",
    ],
    ["forbidden", 403, "Your account does not have permission to view this store."],
    ["api_unconfigured", 503, "This workspace is not connected to a live store yet."],
    [
      "console_oidc_unconfigured",
      503,
      "Archway Console sign-in is not configured for this workspace.",
    ],
    [
      "console_oidc_unavailable",
      503,
      "Archway Console sign-in is temporarily unavailable. Wait a moment and refresh this page.",
    ],
    [
      "auth_unavailable",
      503,
      "Archway Console sign-in is temporarily unavailable. Wait a moment and refresh this page.",
    ],
    [
      "api_unavailable",
      502,
      "Could not reach Convert right now. Check the connection and refresh this page.",
    ],
  ])("explains %s", (error, status, message) => {
    const html = render(<ReportError title="Blocks" error={error} status={status} />);
    expect(html).toContain(`<div role="alert" class="warning">${message}</div>`);
    expect(html).toContain("<summary>Technical details</summary>");
    expect(html).toContain("HTTP status: " + status);
    expect(html).toContain(`<code>${error}</code>`);
    expect(html).not.toMatch(/<details[^>]* open/);
  });

  it("maps a bare status, omits empty details and links to the Console only for store selection", () => {
    expect(render(<ReportError title="x" status={401} />)).toContain("Your session expired");
    expect(render(<ReportError title="x" status={403} />)).toContain("does not have permission");
    expect(render(<ReportError title="x" status={503} />)).toContain(
      "The Convert service is temporarily unavailable. Wait a moment and refresh this page.",
    );
    expect(render(<ReportError title="x" />)).not.toContain("<details");
    const consoleUrl = "https://console.example.org";
    const link = `href="${consoleUrl}"`;
    expect(
      render(<ReportError title="x" error="store_selection_required" consoleUrl={consoleUrl} />),
    ).toContain(link);
    expect(render(<ReportError title="x" status={502} consoleUrl={consoleUrl} />)).not.toContain(
      link,
    );
  });

  it("offers a retry from the route error boundary and announces loading", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    expect(render(<Loading />)).toContain('role="status"');
    const container = document.createElement("div");
    const root = createRoot(container);
    const reset = vi.fn();
    const retry = vi.fn();
    const error = Object.assign(new Error("raw message"), { digest: "123" });
    const click = () => act(() => container.querySelector("button")!.click());
    act(() => root.render(<RouteError error={error} reset={reset} />));
    expect(container.querySelector("button")!.textContent).toBe("Try again");
    expect(container.querySelector("details")!.textContent).toBe("Technical details123");
    click();
    expect(reset).toHaveBeenCalledOnce();
    act(() => root.render(<RouteError error={error} reset={reset} retry={retry} />));
    click();
    expect(retry).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
    act(() => root.unmount());
  });
});

it.each([
  ["a digest", "2847193", 1],
  ["an empty digest", "", 0],
  ["no digest", undefined, 0],
])("never renders the raw route error message with %s", (_name, digest, details) => {
  const error = Object.assign(
    new Error("token=secret-value"),
    digest === undefined ? {} : { digest },
  );
  const html = render(<RouteError error={error} reset={() => {}} />);
  expect(html).not.toContain("secret-value");
  expect(html.match(/<details/g) ?? []).toHaveLength(details);
  if (digest) expect(html).toContain(`<code>${digest}</code>`);
});

it.each([
  ["a number", 123],
  ["a boolean", true],
  ["an object", { id: 123 }],
  ["whitespace", " \t\n "],
])("keeps the route error fallback up without details when the digest is %s", (_name, digest) => {
  const error = Object.assign(new Error("raw message"), { digest }) as unknown as Error & {
    digest?: string;
  };
  const html = render(<RouteError error={error} reset={() => {}} />);
  expect(html).toContain("<h1>Something went wrong</h1>");
  expect(html).toContain("Try again");
  expect(html).not.toContain("<details");
});

const link = (queryEmbedded: boolean) =>
  render(
    <EmbeddedContext.Provider value={{ embedded: true, queryEmbedded }}>
      <WorkspaceLink href="/rulesets" className="x">
        Rulesets
      </WorkspaceLink>
    </EmbeddedContext.Provider>,
  );

describe("WorkspaceLink", () => {
  it("renders plain hrefs outside an embedded workspace", () => {
    expect(render(<WorkspaceLink href="/blocks?x=1">Blocks</WorkspaceLink>)).toBe(
      '<a href="/blocks?x=1">Blocks</a>',
    );
  });

  it("preserves the query only when embedding came from the URL", () => {
    expect(link(true)).toBe('<a class="x" href="/rulesets?embedded=1">Rulesets</a>');
    expect(link(false)).toBe('<a class="x" href="/rulesets">Rulesets</a>');
  });

  it("drives the embedded primary nav", () => {
    const html = render(
      <EmbeddedContext.Provider value={{ embedded: true, queryEmbedded: true }}>
        <AppWorkspace pathname="/" live={false}>
          <p>page</p>
        </AppWorkspace>
      </EmbeddedContext.Provider>,
    );
    expect(html).toContain('<a aria-current="page" href="/?embedded=1">');
    expect(html).toContain('href="/config?embedded=1"');
  });
});

describe("query embedding store", () => {
  it("reads ?embedded= from the current location", () => {
    const { location } = fakeWindow("?embedded=1");
    expect(readQueryEmbedded()).toBe(true);
    location.search = "?embedded=0";
    expect(readQueryEmbedded()).toBe(false);
  });

  it("notifies on pushState, replaceState and popstate, then restores history", async () => {
    const { win, location, history } = fakeWindow("?embedded=1");
    const originalPush = history.pushState;
    const originalReplace = history.replaceState;
    const seen: boolean[] = [];
    const listener = () => seen.push(readQueryEmbedded());

    const unsubscribe = subscribeLocation(listener);
    expect(win.history.pushState).not.toBe(originalPush);

    win.history.pushState({}, "", "/");
    expect(originalPush).toHaveBeenCalledOnce();
    expect(seen).toEqual([]); // deferred out of Next's insertion effects
    await flush();
    expect(seen).toEqual([false]);

    win.history.replaceState({}, "", "/rulesets?embedded=1");
    await flush();
    expect(seen).toEqual([false, true]);

    location.search = "";
    win.dispatchEvent(new Event("popstate"));
    await flush();
    expect(seen).toEqual([false, true, false]);

    unsubscribe();
    expect(win.history.pushState).toBe(originalPush);
    expect(win.history.replaceState).toBe(originalReplace);
    win.dispatchEvent(new Event("popstate"));
    await flush();
    expect(seen).toHaveLength(3);
  });

  it("keeps the history patch until the last subscriber leaves", async () => {
    const { win, history } = fakeWindow();
    const originalPush = history.pushState;
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeLocation(a);
    const offB = subscribeLocation(b);
    offA();
    expect(win.history.pushState).not.toBe(originalPush);
    win.history.pushState({}, "", "/?embedded=1");
    await flush();
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledOnce();
    offB();
    expect(win.history.pushState).toBe(originalPush);
  });

  it("leaves a later wrapper in place on cleanup", () => {
    const { win } = fakeWindow();
    const off = subscribeLocation(() => {});
    const later = vi.fn();
    win.history.pushState = later;
    off();
    expect(win.history.pushState).toBe(later);
  });
});

describe("htmlAttributeStore", () => {
  it("shares one storage listener across subscribers", () => {
    const { win } = fakeWindow();
    const add = vi.spyOn(win, "addEventListener");
    const remove = vi.spyOn(win, "removeEventListener");
    const store = htmlAttributeStore("data-test", "test-key");
    const offA = store.subscribe(() => {});
    const offB = store.subscribe(() => {});
    expect(add.mock.calls.filter(([type]) => type === "storage")).toHaveLength(1);
    offA();
    expect(remove).not.toHaveBeenCalled();
    offB();
    expect(remove.mock.calls.filter(([type]) => type === "storage")).toHaveLength(1);
    const handler = add.mock.calls[0]![1];
    expect(remove.mock.calls[0]![1]).toBe(handler);
  });
});
