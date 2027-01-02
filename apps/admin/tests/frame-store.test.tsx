import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useAppSearch } from "../src/app/app-search";
import { useConsoleFrame } from "../src/app/console-frame";
import { ConvertFrame } from "../src/app/convert-frame";

vi.mock("../src/app/app-search", () => ({
  useAppSearch: vi.fn(),
  workspaceHref: (href: string) => href,
}));
vi.mock("../src/app/console-frame", () => ({ useConsoleFrame: vi.fn() }));

const local = "shop.example.invalid";
const other = { id: "other", name: local, host: "archway" } as const;
const current = { id: "selected", name: "Selected shop", host: "archway" } as const;

function header(storeId: string | undefined, stores: readonly (typeof other | typeof current)[]) {
  vi.mocked(useAppSearch).mockReturnValue({
    search: { label: "Search Convert", onSearchApp: () => [] },
    store: local,
    shopify: true,
  });
  vi.mocked(useConsoleFrame).mockReturnValue({
    schema: "archway.console-frame.v1",
    org: { id: "org", name: "Sample", role: "owner" },
    otherOrgs: [],
    apps: [],
    stores,
    ...(storeId === undefined ? {} : { storeId }),
    attention: { total: 0, byApp: {}, incomplete: [] },
    links: {
      home: "/",
      stores: "/stores",
      attention: "/",
      people: null,
      orgSettings: null,
      mySettings: "/account",
    },
  });
  return renderToStaticMarkup(
    <ConvertFrame pathname="/" consoleSignIn consoleUrl={undefined} focusMode={false}>
      <p>Overview</p>
    </ConvertFrame>,
  );
}

it("uses the verified store name and host even when another name matches the local domain", () => {
  const html = header(current.id, [other, current]);
  expect(html).toContain(current.name);
  expect(html).toContain('data-kind="archway"');
  expect(html).not.toContain('data-kind="shopify"');
});

it.each([undefined, "", " ", "unlisted"])(
  "keeps the local host without a matching store ID (%s)",
  (id) => {
    const html = header(id, [other, current]);
    expect(html).toContain(local);
    expect(html).toContain('data-kind="shopify"');
    expect(html).not.toContain('data-kind="archway"');
  },
);

it("keeps the local name and host when an ID occurs twice", () => {
  const html = header(current.id, [current, current]);
  expect(html).toContain(local);
  expect(html).toContain('data-kind="shopify"');
  expect(html).not.toContain(current.name);
});
