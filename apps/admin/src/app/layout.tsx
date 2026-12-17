import type { CSSProperties, ReactNode } from "react";
import { ARCHWAY_V3_LIGHT_TOKENS as tokens } from "@archwayai/ui/tokens";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/geist-mono";
import Shell from "./shell";
import "./admin.css";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Convert · Archway",
  description: "Experiment and survey reporting",
};
const colors = Object.fromEntries(
  Object.entries(tokens).filter(([key]) => key.startsWith("--color-")),
);
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-ds-surface="app" style={colors as CSSProperties}>
      <body>
        <Shell configured={Boolean(process.env.CONVERT_API_URL)}>{children}</Shell>
      </body>
    </html>
  );
}
