"use client";
import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArchwayAppShell, type ArchwayShellLinkProps } from "@archwayai/ui/shell";
import { ChartSpline, ExternalLink, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import {
  AppWorkspace,
  EmbeddedContext,
  ThemeToggle,
  WorkspaceStatus,
  routes,
  useQueryEmbedded,
  useSidebarCollapsed,
  useThemeMode,
} from "./workspace";

export { AppWorkspace };

const nav = routes.map(([href, label, Icon]) => ({
  href,
  label,
  id: href,
  icon: <Icon size={18} aria-hidden="true" />,
}));

function ShellLink({ href, className, children, "aria-current": current }: ArchwayShellLinkProps) {
  return (
    <Link href={href} className={className} aria-current={current}>
      {children}
    </Link>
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
  const [mode] = useThemeMode();
  const isReportingRoute = pathname === "/" || pathname === "/surveys";
  const live = isReportingRoute ? reportingConfigured : workspaceConfigured;

  if (envEmbedded || queryEmbedded) {
    return (
      <EmbeddedContext.Provider value={{ embedded: true, queryEmbedded: !envEmbedded }}>
        <AppWorkspace pathname={pathname} live={live}>
          {children}
        </AppWorkspace>
      </EmbeddedContext.Provider>
    );
  }
  return (
    <ArchwayAppShell
      surface="app"
      preset="teal"
      mode={mode}
      LinkComponent={ShellLink}
      productName="Archway Convert"
      productMark={<ChartSpline className="mark" size={33} aria-hidden="true" />}
      nav={nav}
      activeId={pathname}
      topBar={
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
      }
    >
      {children}
    </ArchwayAppShell>
  );
}

export default ConvertShell;
