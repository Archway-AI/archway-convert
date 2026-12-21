"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChartSpline, ExternalLink, Menu, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import {
  AppWorkspace,
  EmbeddedContext,
  EmbeddedHeader,
  ThemeToggle,
  WorkspaceLayout,
  WorkspaceStateContext,
  WorkspaceStatus,
  routes,
  useQueryEmbedded,
  useSidebarCollapsed,
  type WorkspaceState,
} from "./workspace";

export { AppWorkspace };

function Rail({ pathname }: { pathname: string }) {
  // The menu belongs to the page it was opened on, so any navigation closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpenOn(null);
      toggle.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);
  const Icon = open ? X : Menu;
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
        aria-expanded={open}
        aria-controls="primary-nav"
        onClick={() => setOpenOn(open ? null : pathname)}
      >
        <Icon size={17} aria-hidden="true" />
        Menu
      </button>
      <nav aria-label="Primary" id="primary-nav" data-open={open ? "true" : undefined}>
        {routes.map(([href, label, Icon]) => {
          const active = pathname === href;
          return (
            <Link
              key={href}
              href={href}
              className="aui-shell__nav-item"
              data-active={active ? "true" : undefined}
              aria-current={active ? "page" : undefined}
              onClick={() => setOpenOn(null)}
            >
              <Icon size={18} aria-hidden="true" />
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
  const label = routes.find(([href]) => href === pathname)?.[1];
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
  const isReportingRoute = pathname === "/" || pathname === "/surveys";
  const configured = isReportingRoute ? reportingConfigured : workspaceConfigured;
  const [reported, setReported] = useState<WorkspaceState | null>(null);
  const state = reported ?? (configured ? "live" : "sample");
  const embedded = envEmbedded || queryEmbedded;
  const context = useMemo(
    () => ({ embedded, queryEmbedded: embedded && !envEmbedded }),
    [embedded, envEmbedded],
  );

  return (
    <EmbeddedContext.Provider value={context}>
      <WorkspaceStateContext.Provider value={setReported}>
        <WorkspaceLayout
          embedded={embedded}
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
      </WorkspaceStateContext.Provider>
    </EmbeddedContext.Provider>
  );
}

export default ConvertShell;
