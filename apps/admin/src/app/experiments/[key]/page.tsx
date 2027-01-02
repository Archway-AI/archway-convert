import { dashboard } from "../../dashboard";
import type { StoreArrival } from "../../store-arrival";
import { experimentEditHref } from "../describe";
export const dynamic = "force-dynamic";
export default async function Experiment({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams?: Promise<StoreArrival>;
}) {
  const { key } = await params;
  const query = await searchParams;
  return dashboard(
    {
      searchParams: Promise.resolve({
        edit: key,
        org_id: query?.org_id,
        store_id: query?.store_id,
      }),
    },
    experimentEditHref(key),
  );
}
