"use client";
import type { CSSProperties } from "react";

export const inline: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "0.65em",
};
export const outline: CSSProperties = {
  background: "transparent",
  color: "inherit",
  width: "auto",
  border: "1px solid color-mix(in srgb, currentColor 22%, transparent)",
};
export const dismiss: CSSProperties = { ...outline, border: 0, paddingInline: "0.4em" };
export const group: CSSProperties = { minWidth: 0, border: 0, margin: 0, padding: 0 };
