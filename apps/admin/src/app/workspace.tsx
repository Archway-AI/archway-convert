"use client";
import { useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import {
  Blocks,
  LayoutDashboard,
  Megaphone,
  MessagesSquare,
  Moon,
  PanelsTopLeft,
  Settings2,
  Store,
  Sun,
  Workflow,
} from "lucide-react";
import { SIDEBAR_STORAGE_KEY, THEME_STORAGE_KEY, parseEmbeddedMode } from "../chrome";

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

/**
 * A tiny store over one <html> attribute. The CSP-hashed pre-paint scripts set the initial value,
 * so the client snapshot reads the DOM; the server snapshot is the static default.
 */
function htmlAttributeStore(attribute: string, storageKey: string) {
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
      listeners.add(listener);
      window.addEventListener("storage", onStorage);
      return () => {
        listeners.delete(listener);
        window.removeEventListener("storage", onStorage);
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

const noSubscription = () => () => {};

/** `?embedded=1` on the current URL. Hosts that can should prefer `CONVERT_ADMIN_EMBEDDED`. */
export function useQueryEmbedded(): boolean {
  return useSyncExternalStore(
    noSubscription,
    () =>
      parseEmbeddedMode({
        searchEmbedded: new URLSearchParams(window.location.search).get("embedded"),
      }),
    () => false,
  );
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

export function WorkspaceStatus({ live }: { live: boolean }) {
  return (
    <span className="row">
      <Store size={17} aria-hidden="true" />
      {live ? "Live workspace" : "Sample workspace"}
    </span>
  );
}

/**
 * Tier-1 shell-free workspace for hosts that draw their own chrome (Commerce GR-16, Shopify App
 * Bridge): a horizontal primary nav and the page, with no rail and no nested sidebar.
 */
export function AppWorkspace({
  pathname,
  live,
  preserveQuery = false,
  children,
}: {
  pathname: string;
  live: boolean;
  /** Carry `?embedded=1` across client navigation when the mode came from the URL. */
  preserveQuery?: boolean;
  children: ReactNode;
}) {
  const [mode] = useThemeMode();
  return (
    <div
      className="convert-embedded-workspace"
      data-embedded="true"
      data-ds-theme="archway"
      data-ds-surface="app"
      data-ds-preset="teal"
      data-ds-mode={mode}
    >
      <a className="aui-shell__skip" href="#main-content">
        Skip to main content
      </a>
      <header>
        <nav aria-label="Primary" className="embedded-nav">
          {routes.map(([href, label, Icon]) => (
            <Link
              key={href}
              href={preserveQuery ? `${href}?embedded=1` : href}
              aria-current={pathname === href ? "page" : undefined}
            >
              <Icon size={16} aria-hidden="true" />
              {label}
            </Link>
          ))}
        </nav>
        <div className="shell-utilities">
          <WorkspaceStatus live={live} />
          <ThemeToggle />
        </div>
      </header>
      <main id="main-content" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
