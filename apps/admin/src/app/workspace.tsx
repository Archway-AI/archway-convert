"use client";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import Link from "next/link";
import {
  Blocks,
  LayoutDashboard,
  Megaphone,
  MessagesSquare,
  Moon,
  PanelsTopLeft,
  Settings2,
  Sun,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import type { FrameIconName } from "@archwayai/ui/frame";
import { THEME_STORAGE_KEY, withEmbeddedQuery } from "../chrome";
import { adminApiPath } from "./admin-fetch";

export type Mode = "light" | "dark";

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "ui-nav-menu": { children?: ReactNode };
    }
  }
}

export const routes = [
  ["/", "Overview", LayoutDashboard, "home"],
  ["/rulesets", "Rulesets", Workflow, "flow"],
  ["/blocks", "Blocks", Blocks, "grid"],
  ["/promos", "Promos", Megaphone, "bag"],
  ["/surveys", "Surveys", MessagesSquare, "people"],
  ["/landing-pages", "Landing pages", PanelsTopLeft, "route"],
  ["/config", "Configuration", Settings2, "gear"],
] as const satisfies readonly (readonly [string, string, LucideIcon, FrameIconName])[];

/** Whether `pathname` is `href` or a page below it. Overview (`/`) matches only itself. */
export const isRouteActive = (pathname: string, href: string) =>
  pathname === href || (href !== "/" && pathname.startsWith(href + "/"));

/**
 * A tiny store over one <html> attribute. The CSP-hashed pre-paint scripts set the initial value,
 * so the client snapshot reads the DOM; the server snapshot is the static default.
 */
export function htmlAttributeStore(attribute: string, storageKey: string) {
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  // Another tab changed the choice: mirror it onto this document too.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey || !event.newValue) return;
    document.documentElement.setAttribute(attribute, event.newValue);
    notify();
  };
  return {
    subscribe(listener: () => void) {
      const own = () => listener();
      listeners.add(own);
      if (listeners.size === 1) window.addEventListener("storage", onStorage);
      return () => {
        if (!listeners.delete(own)) return;
        if (listeners.size === 0) window.removeEventListener("storage", onStorage);
      };
    },
    read: () => document.documentElement.getAttribute(attribute),
    write(value: string) {
      document.documentElement.setAttribute(attribute, value);
      try {
        localStorage.setItem(storageKey, value);
      } catch {
        // Storage can be blocked (private mode, sandboxed iframes); the choice still applies now.
      }
      notify();
    },
  };
}

const theme = htmlAttributeStore("data-ds-mode", THEME_STORAGE_KEY);

export function useThemeMode(): [Mode, () => void] {
  const mode: Mode = useSyncExternalStore(
    theme.subscribe,
    () => (theme.read() === "dark" ? "dark" : "light"),
    () => "light",
  );
  return [mode, () => theme.write(mode === "dark" ? "light" : "dark")];
}

type HistoryMethod = History["pushState"];
const locationListeners = new Set<() => void>();
let historyPatch:
  | {
      push: HistoryMethod;
      replace: HistoryMethod;
      originalPush: HistoryMethod;
      originalReplace: HistoryMethod;
    }
  | undefined;
let notifyQueued = false;

/**
 * Next's router writes history from `useInsertionEffect`, where React forbids scheduling updates,
 * so listeners run on the next microtask.
 */
function notifyLocation() {
  if (notifyQueued) return;
  notifyQueued = true;
  queueMicrotask(() => {
    notifyQueued = false;
    locationListeners.forEach((listener) => listener());
  });
}

/**
 * Subscribes to URL changes from `popstate` and from `history.pushState` / `replaceState`, which
 * fire no event. The history methods are wrapped while anyone listens and restored after the last
 * subscriber leaves, unless something else has wrapped them since.
 */
export function subscribeLocation(listener: () => void): () => void {
  const own = () => listener();
  locationListeners.add(own);
  if (locationListeners.size === 1) {
    const { history } = window;
    const originalPush = history.pushState;
    const originalReplace = history.replaceState;
    const push: HistoryMethod = function (this: History, ...args) {
      originalPush.apply(this, args);
      notifyLocation();
    };
    const replace: HistoryMethod = function (this: History, ...args) {
      originalReplace.apply(this, args);
      notifyLocation();
    };
    history.pushState = push;
    history.replaceState = replace;
    historyPatch = { push, replace, originalPush, originalReplace };
    window.addEventListener("popstate", notifyLocation);
  }
  return () => {
    if (!locationListeners.delete(own) || locationListeners.size > 0) return;
    window.removeEventListener("popstate", notifyLocation);
    const { history } = window;
    if (historyPatch?.push === history.pushState) history.pushState = historyPatch.originalPush;
    if (historyPatch?.replace === history.replaceState)
      history.replaceState = historyPatch.originalReplace;
    historyPatch = undefined;
  };
}

export interface EmbeddedState {
  /** The Tier-1 shell-free workspace is showing. */
  embedded: boolean;
  /** Embedding came from `?embedded=1`, so in-app links must carry it. */
  queryEmbedded: boolean;
}

export const EmbeddedContext = createContext<EmbeddedState>({
  embedded: false,
  queryEmbedded: false,
});

/** `next/link` for in-app routes that keeps `?embedded=1` when the URL enabled embedding. */
export function WorkspaceLink({ href, ...props }: ComponentProps<typeof Link> & { href: string }) {
  const { queryEmbedded } = useContext(EmbeddedContext);
  return <Link {...props} href={withEmbeddedQuery(href, queryEmbedded)} />;
}

export function ThemeToggle() {
  const [mode, toggle] = useThemeMode();
  const Icon = mode === "dark" ? Sun : Moon;
  return (
    <button
      type="button"
      className="btn-secondary shell-utility-btn"
      aria-label={mode === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      onClick={toggle}
    >
      <Icon size={17} aria-hidden="true" />
    </button>
  );
}

/** What a page can report once it has loaded. */
export type LoadedWorkspaceState = "live" | "sample" | "unavailable";
/** `pending`: configured, but the page has not reported yet, so nothing is claimed about it. */
export type WorkspaceState = LoadedWorkspaceState | "pending";

const workspaceStateLabels: Record<WorkspaceState, string> = {
  pending: "Store workspace",
  live: "Live workspace",
  sample: "Sample workspace",
  unavailable: "Workspace unavailable",
};

export const WorkspaceStateContext = createContext<(state: LoadedWorkspaceState | null) => void>(
  () => {},
);

/** The header status and its setter: the page's report, or a neutral default until it arrives. */
export function useWorkspaceState(configured: boolean) {
  const [reported, report] = useState<LoadedWorkspaceState | null>(null);
  const state: WorkspaceState = reported ?? (configured ? "pending" : "sample");
  return [state, report] as const;
}

/**
 * Tells the shell what the page actually loaded. The server renders the shell before the page's
 * data is known, so the header corrects itself after mount and hydration markup stays identical.
 */
export function WorkspaceStateSync({ state }: { state: LoadedWorkspaceState }) {
  const report = useContext(WorkspaceStateContext);
  useEffect(() => {
    report(state);
    return () => report(null);
  }, [report, state]);
  return null;
}

export const FocusModeContext = createContext<(active: boolean) => void>(() => {});

/**
 * Gives a focused editor a wider page while it is open. Like `WorkspaceStateSync`, it runs after
 * mount, so hydration markup stays identical.
 */
export function FocusModeSync({ active }: { active: boolean }) {
  const report = useContext(FocusModeContext);
  useLayoutEffect(() => {
    report(active);
    return () => report(false);
  }, [report, active]);
  return null;
}

export function WorkspaceStatus({ state }: { state: WorkspaceState }) {
  return (
    <span className="row workspace-status" data-state={state}>
      <span className="status-dot" aria-hidden="true" />
      {workspaceStateLabels[state]}
    </span>
  );
}

/** The compact horizontal primary nav the Tier-1 workspace shows in place of the rail. */
export function EmbeddedNav({ pathname }: { pathname: string }) {
  return (
    <nav aria-label="Primary" className="embedded-nav">
      {routes.map(([href, label, Icon]) => (
        <WorkspaceLink
          key={href}
          href={href}
          aria-current={isRouteActive(pathname, href) ? "page" : undefined}
        >
          <Icon size={16} aria-hidden="true" />
          {label}
        </WorkspaceLink>
      ))}
    </nav>
  );
}

/** Shopify Admin shows these links in its own menu, below the app's name. */
export function ShopifyNavMenu() {
  return (
    <ui-nav-menu>
      {/* Shopify does not show this one. It is where the app's name leads. */}
      <a href="/" rel="home">
        Archway
      </a>
      {routes.map(([href, label]) => (
        <a key={href} href={adminApiPath(href).replace(/(.)\/$/, "$1")}>
          {href === "/" ? "Convert overview" : label}
        </a>
      ))}
    </ui-nav-menu>
  );
}

/** The address Shopify opened this window with. Moving between pages drops its query. */
const openedWith = typeof window === "undefined" ? "" : window.location.search;

/** Back to the Archway app's first page, which only opens in Shopify's frame with the store and host. */
export function AllAppsLink({ opened = openedWith }: { opened?: string }) {
  const [href, setHref] = useState("/");
  useEffect(() => {
    const query = new URLSearchParams();
    const from = new URLSearchParams(opened);
    for (const name of ["shop", "host"]) {
      const value = from.get(name);
      if (value) query.set(name, value);
    }
    if (query.size > 0) setHref(`/?${query}`);
  }, [opened]);
  return (
    <a className="all-apps" href={href}>
      ← All apps
    </a>
  );
}

/** The title the shared menu shows for this page, or null where the page draws its own. */
export const FrameTitleContext = createContext<string | null>(null);

/** A page's title. The shared menu already shows the area's name, so it is not said twice. */
export function PageTitle({ children }: { children: string }) {
  const frameTitle = useContext(FrameTitleContext);
  if (frameTitle === null) return <h1>{children}</h1>;
  return children === frameTitle ? null : <h2>{children}</h2>;
}

/** Header content for the embedded workspace: compact nav plus status and theme controls. */
export function EmbeddedHeader({
  pathname,
  state,
  shopify = false,
}: {
  pathname: string;
  state: WorkspaceState;
  shopify?: boolean;
}) {
  return (
    <>
      {shopify ? (
        <>
          <ShopifyNavMenu />
          <AllAppsLink />
        </>
      ) : (
        <EmbeddedNav pathname={pathname} />
      )}
      <div className="shell-utilities">
        <WorkspaceStatus state={state} />
        <ThemeToggle />
      </div>
    </>
  );
}

/**
 * Tier-1 shell-free workspace for hosts that draw their own chrome (Commerce GR-16, Shopify App
 * Bridge): the page with no rail and no nested sidebar, below a horizontal primary nav unless Shopify draws the menu. Controls live
 * in the header and footer, never in `<main>`, so read-only pages stay read-only.
 */
export function AppWorkspace({
  pathname,
  live,
  focusMode = false,
  shopify = false,
  footer,
  children,
}: {
  pathname: string;
  live: boolean;
  focusMode?: boolean;
  shopify?: boolean;
  /** Workspace actions such as the save bar. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const [mode] = useThemeMode();
  const [state, reportState] = useWorkspaceState(live);
  return (
    <WorkspaceStateContext.Provider value={reportState}>
      <div
        className="convert-embedded-workspace"
        data-embedded="true"
        data-ds-theme="archway"
        data-ds-surface="app"
        data-ds-preset="teal"
        data-ds-mode={mode}
      >
        <a className="skip-link" href="#main-content">
          Skip to main content
        </a>
        <header className="embedded-header">
          <EmbeddedHeader pathname={pathname} state={state} shopify={shopify} />
        </header>
        <main
          id="main-content"
          tabIndex={-1}
          className="embedded-main convert-page"
          data-focus-mode={focusMode ? "true" : undefined}
        >
          {children}
        </main>
        {footer}
      </div>
    </WorkspaceStateContext.Provider>
  );
}
