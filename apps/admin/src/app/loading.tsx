"use client";

import { usePathname } from "next/navigation";
import { PageTitle, routes } from "./workspace";
import { WorkspaceLoading } from "./workspace-loading";

export default function Loading() {
  const pathname = usePathname();
  const title = routes.find(([path]) => path === pathname)?.[1] ?? "Convert";
  return (
    <>
      <PageTitle>{title}</PageTitle>
      <WorkspaceLoading title={title} />
    </>
  );
}
