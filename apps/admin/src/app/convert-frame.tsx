"use client";
import {
  createContext,
  useState,
  useCallback,
  useContext,
  type ComponentProps,
  type ReactNode,
} from "react";
import Link from "next/link";
import { AppFrame, type FrameNavItem } from "@archwayai/ui/frame";
import { adminApiPath } from "./admin-fetch";
import { useConsoleFrame } from "./console-frame";
import { useAppSearch } from "./app-search";
import {
  WorkspaceLink,
  EmbeddedContext,
  useCurrentRoute,
  HadLiveSession,
  WorkspaceStateContext,
  type LoadedWorkspaceState,
  FrameTitleContext,
  FrameBackContext,
  PromotionCountContext,
  isRouteActive,
  routes,
  useThemePreference,
} from "./workspace";

const LocalBack = createContext<(() => void) | undefined>(undefined);

function FrameLink({ href, ...rest }: ComponentProps<"a"> & { href: string }) {
  const back = useContext(LocalBack);
  if (back && rest.className === "aui-frame__back")
    return (
      <button type="button" className={rest.className} onClick={back}>
        {rest.children}
      </button>
    );
  // Console and the other apps are whole addresses, so they leave this app.
  if (!href.startsWith("/")) return <a {...rest} href={href} />;
  return <WorkspaceLink {...(rest as Omit<ComponentProps<typeof Link>, "href">)} href={href} />;
}

const items: readonly FrameNavItem[] = routes.map(([href, label, , icon]) => ({
  id: href,
  label,
  href,
  icon,
}));
const groups = [
  { items: items.slice(0, 2) },
  { label: "Offer", items: items.slice(2, 5) },
  { label: "Ask and land", items: items.slice(5, 7) },
  { label: "Check", items: items.slice(7) },
];
function submitSignOut() {
  if (typeof document === "undefined") return;
  const form = document.createElement("form");
  form.method = "post";
  form.action = adminApiPath("/auth/sign-out");
  document.body.appendChild(form);
  form.submit();
}

/** The shared Archway menu around Convert in its own window, with or without Console. */
export function ConvertFrame({
  pathname,
  consoleSignIn,
  browserSignIn = false,
  consoleUrl,
  focusMode,
  children,
}: {
  pathname: string;
  consoleSignIn: boolean;
  browserSignIn?: boolean;
  consoleUrl: string | undefined;
  focusMode: boolean;
  children: ReactNode;
}) {
  const [count, setCount] = useState(0);
  const [back, setBack] = useState<(() => void) | undefined>();
  const registerBack = useCallback((action: (() => void) | undefined) => setBack(() => action), []);
  const [hadSession, setHadSession] = useState(false);
  const trackSession = useCallback((state: LoadedWorkspaceState | null) => {
    if (state === "live") setHadSession(true);
  }, []);
  const consoleFrame = useConsoleFrame(consoleSignIn);
  const theme = useThemePreference();
  const route = useCurrentRoute(pathname);
  const current = items.find(({ id }) => isRouteActive(route, id));
  const { search, store, shopify } = useAppSearch(
    routes,
    useContext(EmbeddedContext).queryEmbedded,
    useContext(EmbeddedContext).opened,
  );
  const match =
    typeof consoleFrame === "object"
      ? consoleFrame.stores.find((item) =>
          consoleFrame.storeId ? item.id === consoleFrame.storeId : item.name === store,
        )
      : undefined;
  const title = current?.label ?? "Convert";
  return (
    <LocalBack.Provider value={back}>
      <AppFrame
        appSlug="convert"
        appName="Convert"
        console={consoleFrame}
        title={title}
        appHome="/"
        search={search}
        organizationName="Archway"
        {...(store || match
          ? {
              store: {
                kind: "fixed" as const,
                name: match?.name ?? store,
                host: match?.host ?? (shopify ? ("shopify" as const) : ("archway" as const)),
              },
            }
          : {})}
        nav={
          route === "/config?view=transfer"
            ? {
                kind: "menu",
                currentId: route,
                groups: [
                  {
                    items: [
                      {
                        id: route,
                        href: route,
                        label: "Import and export",
                        icon: "page",
                      },
                    ],
                  },
                ],
                back: { href: "/", label: "Convert" },
              }
            : {
                kind: "menu",
                currentId: current?.id ?? "",
                groups: count
                  ? groups.map((group) => ({
                      ...group,
                      items: group.items.map((item) =>
                        item.id === "/experiments"
                          ? { ...item, count, countLabel: count + " ready to promote" }
                          : item,
                      ),
                    }))
                  : groups,
                settings: {
                  id: "/config?view=transfer",
                  href: "/config?view=transfer",
                  label: "Convert settings",
                  icon: "gear",
                },
              }
        }
        account={{
          name: "Store operator",
          theme,
          items: [
            // With Console's answer, the menu already links to it.
            ...(consoleUrl && typeof consoleFrame === "string"
              ? [{ label: "Archway Console", href: consoleUrl }]
              : []),
            ...(browserSignIn ? [{ label: "Sign out", onSelect: submitSignOut }] : []),
          ],
        }}
        LinkComponent={FrameLink}
        mainId="main-content"
      >
        <FrameTitleContext.Provider value={title}>
          <div className="convert-page" data-focus-mode={focusMode ? "true" : undefined}>
            <FrameBackContext.Provider value={registerBack}>
              <WorkspaceStateContext.Provider value={trackSession}>
                <HadLiveSession.Provider value={hadSession}>
                  <PromotionCountContext.Provider value={setCount}>
                    {children}
                  </PromotionCountContext.Provider>
                </HadLiveSession.Provider>
              </WorkspaceStateContext.Provider>
            </FrameBackContext.Provider>
          </div>
        </FrameTitleContext.Provider>
      </AppFrame>
    </LocalBack.Provider>
  );
}
