import type { ReactNode } from "react";
import { dashboard, type DashboardProps } from "./dashboard";

export const dynamic = "force-dynamic";
// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Dashboard(): Promise<ReactNode>;
export default async function Dashboard(props: DashboardProps): Promise<ReactNode>;
export default async function Dashboard(props?: DashboardProps) {
  return dashboard(props, "/");
}
