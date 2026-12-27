import { dashboard, type DashboardProps } from "../dashboard";
export const dynamic = "force-dynamic";

export default function Experiments(props: DashboardProps) {
  return dashboard(props, "/experiments");
}
