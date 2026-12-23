import type { ReactNode } from "react";
import { Badge } from "@archwayai/ui/ui";
import { Store } from "lucide-react";
import { PageTitle, WorkspaceStateSync } from "./app/workspace";

/**
 * The page title bar: the verified store on live pages, "Sample data" on preview ones. Pages render
 * it only once their data has loaded, so it also reports that state to the shell's header.
 */
export function PageHeader({
  title,
  sample,
  shopDomain,
  children,
}: {
  title: string;
  sample: boolean;
  shopDomain?: string | undefined;
  children?: ReactNode;
}) {
  return (
    <div className="between page-header">
      <WorkspaceStateSync state={sample ? "sample" : "live"} />
      <PageTitle>{title}</PageTitle>
      <div className="row">
        {sample && <Badge>Sample data</Badge>}
        {!sample && shopDomain && (
          <span className="store-identity">
            <Store size={15} aria-hidden="true" />
            <span className="sr-only">Store: </span>
            {shopDomain}
          </span>
        )}
        {children}
      </div>
    </div>
  );
}
