import type { ReactNode } from "react";
import { Badge } from "@archwayai/ui/ui";
import { Store } from "lucide-react";

/** The page title bar: the verified store on live pages, "Sample data" on preview ones. */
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
    <div className="between">
      <h1>{title}</h1>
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
