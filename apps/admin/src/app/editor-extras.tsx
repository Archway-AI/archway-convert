"use client";

import { createContext, useContext, type ReactNode } from "react";
import { Disclosure } from "@archwayai/ui/ui";
import { createPortal } from "react-dom";

export const EditorExtrasTarget = createContext<HTMLDivElement | null | undefined>(undefined);

/** Keep preview controls with the editor's other optional settings. */
export function EditorExtras({ children }: { children: ReactNode }) {
  const target = useContext(EditorExtrasTarget);
  if (target === undefined) return <Disclosure summary="For developers">{children}</Disclosure>;
  return target && createPortal(children, target);
}
