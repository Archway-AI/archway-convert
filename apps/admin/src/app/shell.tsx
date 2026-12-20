"use client";
import { useMemo, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChartSpline, ExternalLink, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import {
  AppWorkspace,
  EmbeddedContext,
  EmbeddedHeader,
  ThemeToggle,
  WorkspaceLayout,
  WorkspaceStatus,
  routes,
  useQueryEmbedded,
  useSidebarCollapsed,
} from "./workspace";

export { AppWorkspace };

function Rail({ pathname }: { pathname: string }) {
  return (
    <aside className="aui-shell__rail" aria-label="Workspace navigation">
      <div>
        <ChartSpline className="mark" size={33} aria-hidden="true" />
        <span>Archway Convert</span>
      </div>
      <nav aria-label="Primary">
        {routes.map(([href, label, Icon]) => {
          const active = pathname === href;
          return (
            <Link
              key={href}
              href={href}
              className="aui-shell__nav-item"
              data-active={active ? "true" : undefined}
              aria-current={active ? "page" : undefined}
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
  const live = isReportingRoute ? reportingConfigured : workspaceConfigured;
  const embedded = envEmbedded || queryEmbedded;
  const context = useMemo(
    () => ({ embedded, queryEmbedded: embedded && !envEmbedded }),
    [embedded, envEmbedded],
  );

  return (
    <EmbeddedContext.Provider value={context}>
      <WorkspaceLayout
        embedded={embedded}
        rail={<Rail pathname={pathname} />}
        header={
          embedded ? (
            <EmbeddedHeader pathname={pathname} live={live} />
          ) : (
            <>
              <span className="row">
                <SidebarToggle />
                <WorkspaceStatus live={live} />
              </span>
              <span className="shell-utilities">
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
    </EmbeddedContext.Provider>
  );
}

export default ConvertShell;
