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
} from "lucide-react";
import {
  SIDEBAR_STORAGE_KEY,
  THEME_STORAGE_KEY,
  parseEmbeddedMode,
  withEmbeddedQuery,
} from "../chrome";

export type Mode = "light" | "dark";

export const routes = [
  ["/", "Overview", LayoutDashboard],
  ["/rulesets", "Rulesets", Workflow],
  ["/blocks", "Blocks", Blocks],
  ["/promos", "Promos", Megaphone],
  ["/surveys", "Surveys", MessagesSquare],
  ["/landing-pages", "Landing pages", PanelsTopLeft],
  ["/config", "Configuration", Settings2],
] as const;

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
const sidebar = htmlAttributeStore("data-sidebar", SIDEBAR_STORAGE_KEY);

export function useThemeMode(): [Mode, () => void] {
  const mode: Mode = useSyncExternalStore(
    theme.subscribe,
    () => (theme.read() === "dark" ? "dark" : "light"),
    () => "light",
  );
  return [mode, () => theme.write(mode === "dark" ? "light" : "dark")];
}

export function useSidebarCollapsed(): [boolean, () => void] {
  const collapsed = useSyncExternalStore(
    sidebar.subscribe,
    () => sidebar.read() === "collapsed",
    () => false,
  );
  return [collapsed, () => sidebar.write(collapsed ? "expanded" : "collapsed")];
}

/** `?embedded=1` on the current URL. */
export function readQueryEmbedded(): boolean {
  return parseEmbeddedMode({
    searchEmbedded: new URLSearchParams(window.location.search).get("embedded"),
  });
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

/**
 * `?embedded=1` on the current URL, tracking client-side history changes. `initial` is the
 * request-time value from the proxy, so hydration matches the server-rendered chrome.
 */
export function useQueryEmbedded(initial: boolean): boolean {
  return useSyncExternalStore(subscribeLocation, readQueryEmbedded, () => initial);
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
 * Collapses the standalone rail while a focused editor is open. Like `WorkspaceStateSync`, it runs
 * after mount, so hydration markup stays identical.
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

/**
 * The one layout tree behind both the standalone shell and the Tier-1 embedded workspace. Every
 * slot keeps its position whichever mode is showing, so toggling `?embedded=1` never remounts the
 * page and its local state (drafts, open panels) survives. Controls live in the header, never in
 * `<main>`, so read-only pages stay read-only.
 */
export function WorkspaceLayout({
  embedded,
  rail,
  header,
  footer,
  focusMode = false,
  children,
}: {
  embedded: boolean;
  /** Standalone navigation rail; never rendered when embedded. */
  rail?: ReactNode;
  header: ReactNode;
  /** Workspace actions such as the save bar, kept out of `<main>` like the header controls. */
  footer?: ReactNode;
  /** A focused editor is open, so the rail gives up its space. */
  focusMode?: boolean;
  children: ReactNode;
}) {
  const [mode] = useThemeMode();
  return (
    <div
      className={embedded ? "convert-embedded-workspace" : "aui-shell"}
      data-embedded={embedded ? "true" : undefined}
      data-focus-mode={focusMode ? "true" : undefined}
      data-ds-theme="archway"
      data-ds-surface="app"
      data-ds-preset="teal"
      data-ds-mode={mode}
    >
      <a className="aui-shell__skip" href="#main-content">
        Skip to main content
      </a>
      {embedded ? null : rail}
      <div className="aui-shell__body">
        <header className={embedded ? "embedded-header" : "aui-shell__header"}>{header}</header>
        <main
          id="main-content"
          tabIndex={-1}
          className={embedded ? "embedded-main" : "aui-shell__main"}
        >
          {children}
        </main>
        {footer}
      </div>
    </div>
  );
}

/** Header content for the embedded workspace: compact nav plus status and theme controls. */
export function EmbeddedHeader({ pathname, state }: { pathname: string; state: WorkspaceState }) {
  return (
    <>
      <EmbeddedNav pathname={pathname} />
      <div className="shell-utilities">
        <WorkspaceStatus state={state} />
        <ThemeToggle />
      </div>
    </>
  );
}

/**
 * Tier-1 shell-free workspace for hosts that draw their own chrome (Commerce GR-16, Shopify App
 * Bridge): a horizontal primary nav and the page, with no rail and no nested sidebar.
 */
export function AppWorkspace({
  pathname,
  live,
  children,
}: {
  pathname: string;
  live: boolean;
  children: ReactNode;
}) {
  const [state, reportState] = useWorkspaceState(live);
  return (
    <WorkspaceStateContext.Provider value={reportState}>
      <WorkspaceLayout embedded header={<EmbeddedHeader pathname={pathname} state={state} />}>
        {children}
      </WorkspaceLayout>
    </WorkspaceStateContext.Provider>
  );
}
