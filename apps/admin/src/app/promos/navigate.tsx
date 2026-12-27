"use client";
import { useRouter } from "next/navigation";
import { useContext, useEffect } from "react";
import { workspaceHref } from "../app-search";
import { EmbeddedContext } from "../workspace";

export const editHref = (key: string) => `/promos?edit=${encodeURIComponent(key)}`;

/** Navigates once rendered. The list itself then needs no router to render on the server. */
export function Navigate({ href, replace = false }: { href: string; replace?: boolean }) {
  const router = useRouter();
  const { queryEmbedded, opened } = useContext(EmbeddedContext);
  const target = workspaceHref(href, queryEmbedded, opened);
  useEffect(() => {
    if (replace) router.replace(target);
    else router.push(target);
  }, [router, target, replace]);
  return null;
}
