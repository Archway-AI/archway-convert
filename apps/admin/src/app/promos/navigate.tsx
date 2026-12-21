"use client";
import { useRouter } from "next/navigation";
import { useContext, useEffect } from "react";
import { withEmbeddedQuery } from "../../chrome";
import { EmbeddedContext } from "../workspace";

export const editHref = (key: string) => `/promos?edit=${encodeURIComponent(key)}`;

/** Navigates once rendered. The list itself then needs no router to render on the server. */
export function Navigate({ href, replace = false }: { href: string; replace?: boolean }) {
  const router = useRouter();
  const { queryEmbedded } = useContext(EmbeddedContext);
  const target = withEmbeddedQuery(href, queryEmbedded);
  useEffect(() => {
    if (replace) router.replace(target);
    else router.push(target);
  }, [router, target, replace]);
  return null;
}
