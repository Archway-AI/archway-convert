"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChartSpline, ExternalLink, Menu, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { DraftBar } from "./draft-bar";
import { DraftProvider } from "./draft-store";
import {
  AppWorkspace,
  EmbeddedContext,
  EmbeddedHeader,
  FocusModeContext,
  ThemeToggle,
  WorkspaceLayout,
  WorkspaceStateContext,
  WorkspaceStatus,
  isRouteActive,
  routes,
  useQueryEmbedded,
  useSidebarCollapsed,
  useWorkspaceState,
} from "./workspace";

export { AppWorkspace };

function Rail({ pathname }: { pathname: string }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  // Back/forward and in-page links change the route without a click in this menu.
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);
  const Icon = menuOpen ? X : Menu;
  return (
    <aside className="aui-shell__rail" aria-label="Workspace navigation">
      <div>
        <ChartSpline className="mark" size={33} aria-hidden="true" />
        <span>Archway Convert</span>
      </div>
      <button
        ref={toggle}
        type="button"
        className="btn-secondary mobile-nav-toggle"
        aria-expanded={menuOpen}
        aria-controls="primary-nav"
        onClick={() => setMenuOpen(!menuOpen)}
      >
        <Icon size={17} aria-hidden="true" />
        Menu
      </button>
      <nav aria-label="Primary" id="primary-nav" data-open={menuOpen ? "true" : undefined}>
        {routes.map(([href, label, RouteIcon]) => {
          const active = isRouteActive(pathname, href);
          return (
            <Link
              key={href}
              href={href}
              className="aui-shell__nav-item"
              data-active={active ? "true" : undefined}
              aria-current={active ? "page" : undefined}
              onClick={() => setMenuOpen(false)}
            >
              <RouteIcon size={18} aria-hidden="true" />
              <span>{label}</span>
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}

function SidebarToggle() {
  const [collapsed, toggle] = useSidebarCollapsed();
  const Icon = collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <button
      type="button"
      className="btn-secondary shell-utility-btn sidebar-toggle"
      aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
      aria-expanded={!collapsed}
      onClick={toggle}
    >
      <Icon size={17} aria-hidden="true" />
    </button>
  );
}

function Breadcrumb({ pathname }: { pathname: string }) {
  const label = routes.find(([href]) => isRouteActive(pathname, href))?.[1];
  return (
    <span className="breadcrumb">
      Convert
      {label && (
        <>
          <span className="breadcrumb-divider"> / </span>
          <strong>{label}</strong>
        </>
      )}
    </span>
  );
}

export interface ShellProps {
  children: ReactNode;
  reportingConfigured: boolean;
  workspaceConfigured: boolean;
  /** Server-resolved `CONVERT_ADMIN_EMBEDDED`: links stay clean because the host always embeds. */
  envEmbedded?: boolean;
  /** Request-time `?embedded=1` from the proxy; the client then tracks history changes. */
  initialQueryEmbedded?: boolean;
  /** Pre-validated by `parseConsoleReturnUrl`. */
  consoleUrl?: string | undefined;
}

export function ConvertShell({
  children,
  reportingConfigured,
  workspaceConfigured,
  envEmbedded = false,
  initialQueryEmbedded = false,
  consoleUrl,
}: ShellProps) {
  const pathname = usePathname();
  const queryEmbedded = useQueryEmbedded(initialQueryEmbedded);
  const isReportingRoute = ["/", "/surveys"].some((href) => isRouteActive(pathname, href));
  const configured = isReportingRoute ? reportingConfigured : workspaceConfigured;
  const [state, reportState] = useWorkspaceState(configured);
  const [focusMode, setFocusMode] = useState(false);
  const embedded = envEmbedded || queryEmbedded;
  const context = useMemo(
    () => ({ embedded, queryEmbedded: embedded && !envEmbedded }),
    [embedded, envEmbedded],
  );

  return (
    <EmbeddedContext.Provider value={context}>
      <WorkspaceStateContext.Provider value={reportState}>
        <FocusModeContext.Provider value={setFocusMode}>
          <DraftProvider>
            <WorkspaceLayout
              embedded={embedded}
              focusMode={focusMode}
              footer={<DraftBar />}
              rail={<Rail pathname={pathname} />}
              header={
                embedded ? (
                  <EmbeddedHeader pathname={pathname} state={state} />
                ) : (
                  <>
                    <span className="row">
                      <SidebarToggle />
                      <Breadcrumb pathname={pathname} />
                    </span>
                    <span className="shell-utilities">
                      <WorkspaceStatus state={state} />
                      {consoleUrl ? (
                        <a className="console-link" href={consoleUrl} rel="noopener noreferrer">
                          Archway Console
                          <ExternalLink size={14} aria-hidden="true" />
                        </a>
                      ) : null}
                      <ThemeToggle />
                    </span>
                  </>
                )
              }
            >
              {children}
            </WorkspaceLayout>
          </DraftProvider>
        </FocusModeContext.Provider>
      </WorkspaceStateContext.Provider>
    </EmbeddedContext.Provider>
  );
}

export default ConvertShell;
