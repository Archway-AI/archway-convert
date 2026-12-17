"use client";
import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArchwayAppShell, type ArchwayShellLinkProps } from "@archwayai/ui/shell";

import {
  ChartSpline,
  LayoutDashboard,
  Workflow,
  Blocks,
  Megaphone,
  MessagesSquare,
  PanelsTopLeft,
  Settings2,
  Store,
} from "lucide-react";
const routes = [
  ["/", "Overview", LayoutDashboard],
  ["/rulesets", "Rulesets", Workflow],
  ["/blocks", "Blocks", Blocks],
  ["/promos", "Promos", Megaphone],
  ["/surveys", "Surveys", MessagesSquare],
  ["/landing-pages", "Landing pages", PanelsTopLeft],
  ["/config", "Configuration", Settings2],
] as const;
const nav = routes.map(([href, label, Icon]) => ({
  href,
  label,
  id: href,
  icon: <Icon size={18} />,
}));
function ShellLink({ href, className, children, "aria-current": current }: ArchwayShellLinkProps) {
  return (
    <Link href={href} className={className} aria-current={current}>
      {children}
    </Link>
  );
}
export default function Shell({
  children,
  reportingConfigured,
  workspaceConfigured,
}: {
  children: ReactNode;
  reportingConfigured: boolean;
  workspaceConfigured: boolean;
}) {
  const pathname = usePathname();
  const isReportingRoute = pathname === "/" || pathname === "/surveys";
  const live = isReportingRoute ? reportingConfigured : workspaceConfigured;
  return (
    <ArchwayAppShell
      surface="app"
      LinkComponent={ShellLink}
      productName="Archway Convert"
      productMark={<ChartSpline className="mark" size={33} />}
      nav={nav}
      activeId={pathname}
      topBar={
        <span className="row">
          <Store size={17} />
          {live ? "Live workspace" : "Sample workspace"}
        </span>
      }
    >
      {children}
    </ArchwayAppShell>
  );
}
