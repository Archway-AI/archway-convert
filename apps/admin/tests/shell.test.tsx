import { expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";

vi.mock("next/navigation", () => ({ usePathname: () => "/promos" }));

import Shell, { AppWorkspace, ConvertShell } from "../src/app/shell";

const routeCount = (html: string) =>
  html.match(/<nav aria-label="Primary"[^>]*>(.*?)<\/nav>/)![1]!.match(/<a /g)!.length;

it("renders the standalone shell with header-only utilities", () => {
  const html = render(
    <ConvertShell
      reportingConfigured={false}
      workspaceConfigured={false}
      consoleUrl="https://console.archwayai.com"
    >
      <p>page</p>
    </ConvertShell>,
  );
  expect(Shell).toBe(ConvertShell);
  expect(html).toContain("<aside");
  expect(routeCount(html)).toBe(7);
  expect(html).toContain('aria-label="Switch to dark mode"');
  expect(html).toContain('aria-label="Collapse sidebar"');
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain("Sample workspace");
  expect(html).toMatch(
    /<header[^>]*>.*href="https:\/\/console\.archwayai\.com" rel="noopener noreferrer">Archway Console/,
  );
  const main = html.slice(html.indexOf("<main"));
  expect(main).not.toContain("<button");
  expect(main).not.toContain("Archway Console");
});

it("omits the console link unless a validated URL is provided", () => {
  const html = render(
    <ConvertShell reportingConfigured workspaceConfigured>
      <p>page</p>
    </ConvertShell>,
  );
  expect(html).not.toContain("Archway Console");
  expect(html).toContain("Live workspace");
});

it("renders the Tier-1 embedded workspace without any sidebar", () => {
  const html = render(
    <ConvertShell reportingConfigured={false} workspaceConfigured={false} serverEmbedded>
      <p>page</p>
    </ConvertShell>,
  );
  expect(html).not.toContain("<aside");
  expect(html).toContain('data-embedded="true"');
  expect(html).toContain('<main id="main-content"');
  expect(routeCount(html)).toBe(7);
  expect(html).toContain('<a aria-current="page" href="/promos">');
  expect(html).not.toContain("?embedded=1");
  const main = html.slice(html.indexOf("<main"));
  expect(main).not.toContain("<button");
});

it("keeps ?embedded=1 on links when the mode came from the URL", () => {
  const html = render(
    <AppWorkspace pathname="/" live={false} preserveQuery>
      <p>page</p>
    </AppWorkspace>,
  );
  expect(html).toContain('href="/config?embedded=1"');
});
