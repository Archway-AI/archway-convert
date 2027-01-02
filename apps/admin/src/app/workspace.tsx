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
  Clock,
  FlaskConical,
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
import { useAppSearch, workspaceHref } from "./app-search";
import { FrameSearchControl, type FrameIconName } from "@archwayai/ui/frame";
import { THEME_STORAGE_KEY } from "../chrome";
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
  ["/experiments", "Experiments", FlaskConical, "trend"],
  ["/rulesets", "Offer rules", Workflow, "flow"],
  ["/blocks", "Blocks", Blocks, "grid"],
  ["/promos", "Promos", Megaphone, "bag"],
  ["/surveys", "Surveys", MessagesSquare, "people"],
  ["/landing-pages", "Landing pages", PanelsTopLeft, "page"],
  ["/config", "Publish", Settings2, "check"],
  ["/config?view=activity", "Activity", Clock, "clock"],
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

type Preference = Mode | "auto";
const theme = htmlAttributeStore("data-theme-preference", THEME_STORAGE_KEY);

function readPreference(): Preference {
  let value = theme.read();
  if (!value) {
    try {
      value = localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      value = document.documentElement.getAttribute("data-ds-mode");
    }
  }
  return value === "dark" || value === "light" ? value : "auto";
}

export function useThemePreference() {
  const saved = useSyncExternalStore(theme.subscribe, readPreference, () => null);
  const value = saved ?? "auto";
  const [systemDark, setSystemDark] = useState<boolean>();
  useLayoutEffect(() => {
    if (value !== "auto" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [value]);
  const mode: Mode = value === "auto" ? (systemDark ? "dark" : "light") : value;
  useLayoutEffect(() => {
    // Keep the pre-paint mode until hydration has read the preference and OS setting.
    if (
      saved === null ||
      (saved === "auto" && systemDark === undefined && typeof window.matchMedia === "function")
    )
      return;
    document.documentElement.setAttribute("data-ds-mode", mode);
  }, [mode, saved, systemDark]);
  return { mode, value, onChange: (choice: Preference) => theme.write(choice) };
}

export function useThemeMode(): [Mode, () => void] {
  const { mode, onChange } = useThemePreference();
  return [mode, () => onChange(mode === "dark" ? "light" : "dark")];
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
  opened?: string;
}

export const EmbeddedContext = createContext<EmbeddedState>({
  embedded: false,
  queryEmbedded: false,
});

/** `next/link` for in-app routes that keeps `?embedded=1` when the URL enabled embedding. */
export function WorkspaceLink({ href, ...props }: ComponentProps<typeof Link> & { href: string }) {
  const { queryEmbedded, opened } = useContext(EmbeddedContext);
  return <Link {...props} href={workspaceHref(href, queryEmbedded, opened)} />;
}

export const WorkspaceReload = createContext<(() => void) | undefined>(undefined);

export function RetryRead() {
  return (
    <a
      href=""
      onClick={(event) => {
        // Reload even if a fragment would turn this into a same-document navigation.
        event.preventDefault();
        window.location.reload();
      }}
    >
      Try again
    </a>
  );
}

export function ThemeToggle() {
  const { mode, onChange } = useThemePreference();
  const Icon = mode === "dark" ? Sun : Moon;
  return (
    <button
      type="button"
      className="btn-secondary shell-utility-btn"
      aria-label={mode === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      onClick={() => onChange(mode === "dark" ? "light" : "dark")}
    >
      <Icon size={17} aria-hidden="true" />
    </button>
  );
}

/** What a page can report once it has loaded. */
const phoneQuery = "(max-width: 560px)";
function subscribePhone(notify: () => void) {
  const media = window.matchMedia?.(phoneQuery);
  media?.addEventListener("change", notify);
  return () => media?.removeEventListener("change", notify);
}

export function usePhoneLayout() {
  return useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia?.(phoneQuery).matches ?? false,
    () => false,
  );
}

export type LoadedWorkspaceState = "preview" | "live" | "sample" | "unavailable" | "sign-in";
/** `pending`: configured, but the page has not reported yet, so nothing is claimed about it. */
export type WorkspaceState = Exclude<LoadedWorkspaceState, "sign-in"> | "pending";

const workspaceStateLabels: Record<WorkspaceState, string> = {
  pending: "Store workspace",
  preview: "Preview",
  live: "Live workspace",
  sample: "Sample workspace",
  unavailable: "Workspace unavailable",
};

/** Only the standalone frame needs to know when the page is asking for sign-in. */
export const SignInPromptContext = createContext<((shown: boolean | null) => void) | null>(null);
export const AccountHasSignOut = createContext(false);
export const HadLiveSession = createContext(false);
export const WorkspaceStateContext = createContext<(state: LoadedWorkspaceState | null) => void>(
  () => {},
);

/** The header status and its setter: the page's report, or a neutral default until it arrives. */
export function useWorkspaceState(configured: boolean) {
  const [reported, report] = useState<LoadedWorkspaceState | null>(null);
  const state: WorkspaceState =
    reported === "sign-in" ? "unavailable" : (reported ?? (configured ? "pending" : "sample"));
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
export function useCurrentRoute(pathname: string) {
  const query = useSyncExternalStore(
    subscribeLocation,
    () => window.location.search,
    () => "",
  );
  const params = new URLSearchParams(query);
  if (pathname === "/config" && params.get("view") === "activity") return "/config?view=activity";
  if (pathname === "/config" && params.get("view") === "transfer") return "/config?view=transfer";
  if (pathname === "/" && (params.get("edit") || params.get("new") === "1")) return "/experiments";
  return pathname;
}
export function EmbeddedNav({ pathname }: { pathname: string }) {
  const current = useCurrentRoute(pathname);
  return (
    <nav aria-label="Primary" className="embedded-nav">
      {routes.map(([href, label, Icon]) => (
        <WorkspaceLink
          key={href}
          href={href}
          aria-current={isRouteActive(current, href) ? "page" : undefined}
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
  const { queryEmbedded, opened } = useContext(EmbeddedContext);
  return (
    <ui-nav-menu>
      {/* Shopify does not show this one. It is where the app's name leads. */}
      {/* boundaries-allow: flagship Shopify app root link */}
      <a href="/" rel="home">
        Archway
      </a>
      {routes.map(([href, label]) => (
        <a
          key={href}
          href={workspaceHref(adminApiPath(href).replace(/(.)\/$/, "$1"), queryEmbedded, opened)}
        >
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
export const DraftSlotContext = createContext<(node: HTMLDivElement | null) => void>(() => {});
export const EditorNoticeSlotContext = createContext<
  (slot: { dirty: boolean; noticeSlot: HTMLDivElement } | null) => void
>(() => {});

export const PromotionCountContext = createContext<((count: number) => void) | null>(null);
export const FrameBackContext = createContext<((action: (() => void) | undefined) => void) | null>(
  null,
);
export const EmbeddedStoreSlot = createContext<HTMLDivElement | null>(null);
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
  const { search, store } = useAppSearch(
    routes,
    useContext(EmbeddedContext).queryEmbedded,
    useContext(EmbeddedContext).opened,
  );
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
        <FrameSearchControl appName="Convert" contextKey={store} search={search} />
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
  const { mode } = useThemePreference();
  const [state, reportState] = useWorkspaceState(live);
  const [storeSlot, setStoreSlot] = useState<HTMLDivElement | null>(null);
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
          <div ref={setStoreSlot} className="embedded-store" />
          <EmbeddedHeader pathname={pathname} state={state} shopify={shopify} />
        </header>
        <EmbeddedStoreSlot.Provider value={storeSlot}>
          <main
            id="main-content"
            tabIndex={-1}
            className="embedded-main convert-page"
            data-focus-mode={focusMode ? "true" : undefined}
          >
            {children}
          </main>
        </EmbeddedStoreSlot.Provider>
        {footer}
      </div>
    </WorkspaceStateContext.Provider>
  );
}
