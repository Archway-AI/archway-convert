import { dashboard } from "../../dashboard";
import { experimentEditHref } from "../describe";
export const dynamic = "force-dynamic";
export default async function Experiment({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return dashboard({ searchParams: Promise.resolve({ edit: key }) }, experimentEditHref(key));
}
