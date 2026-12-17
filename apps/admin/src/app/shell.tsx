"use client";
import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArchwayAppShell, type ArchwayShellLinkProps } from "@archwayai/ui/shell";
import { Badge } from "@archwayai/ui/ui";
import {
  ChartSpline,
  LayoutDashboard,
  Workflow,
  Blocks,
  MessagesSquare,
  PanelsTopLeft,
  Settings2,
  Store,
} from "lucide-react";
const routes = [
  ["/", "Overview", LayoutDashboard],
  ["/rulesets", "Rulesets", Workflow],
  ["/blocks", "Blocks", Blocks],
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
export default function Shell({ children }: { children: ReactNode }) {
  return (
    <ArchwayAppShell
      surface="app"
      LinkComponent={ShellLink}
      productName="Archway Convert"
      productMark={<ChartSpline className="mark" size={33} />}
      nav={nav}
      activeId={usePathname()}
      topBar={
        <>
          <span className="row">
            <Store size={17} />
            Fieldwork Goods
          </span>
          <Badge tone="accent">Sample workspace</Badge>
        </>
      }
    >
      {children}
    </ArchwayAppShell>
  );
}
