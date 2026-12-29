import { createElement, useMemo } from "react";
import type { AppSearch } from "@archwayai/ui/frame";
import { withEmbeddedQuery } from "../chrome";
import { useRouter } from "next/navigation";
import { requestLeave } from "./leave";
/** Carry only workspace parameters. Never forward sign-in tokens or previous editor state. */
export function workspaceHref(href: string, embedded: boolean, opened = "") {
  if (!href.startsWith("/") || href.startsWith("//")) return href;
  if (!opened) return withEmbeddedQuery(href, embedded);
  const url = new URL(withEmbeddedQuery(href, embedded), "https://convert.invalid");
  const params = new URLSearchParams(opened);
  for (const key of ["host", "shop", "tenantId", "storeId", "store"]) {
    const value = params.get(key);
    if (value && !url.searchParams.has(key)) url.searchParams.set(key, value);
  }
  return url.pathname + url.search + url.hash;
}
import {
  applyStagedDraft,
  useDraftStore,
  experimentsOf,
  rulesetsOf,
  blocksOf,
  promosOf,
  surveysOf,
  landingPagesOf,
} from "./draft-store";
import { shippingTitle, promoCurrency, isObject, str, type Json } from "./config/promo-builder";
import { blockTitle, profileBlockTitle, readBlock } from "./blocks/describe";
import { FileText, Plus, Search, type LucideIcon } from "lucide-react";
import { locationLabel, statusLabel, experimentEditHref } from "./experiments/describe";

type Destination = {
  label: string;
  href: string;
  group: string;
  key?: string;
  icon?: LucideIcon;
  detail?: string;
  hint?: string;
};

export function recordName(entry: Json, profile?: Json) {
  const block = !!entry["blockType"] && readBlock(entry);
  if (entry["kind"] === "promo_bar" && typeof entry["freeShippingThresholdCents"] === "number")
    return shippingTitle(entry["freeShippingThresholdCents"], promoCurrency(entry));
  const messages = entry["messages"];
  return block
    ? profile
      ? profileBlockTitle(block, profile)
      : blockTitle(block)
    : str(entry["name"]) ||
        str(entry["title"]) ||
        str(entry["heading"]) ||
        str(entry["prompt"]) ||
        (Array.isArray(messages) ? str(messages[0]) : "");
}

const hints: Record<string, string> = {
  "/experiments": "Reports and drafts",
  "/rulesets": "Offer rules",
  "/experiments?new=1": "Create a draft",
  "/rulesets?check=1": "Read published rules",
};

export function useAppSearch(
  routes: readonly (readonly [string, string, LucideIcon, ...unknown[]])[],
  embedded = false,
  opened = "",
) {
  const router = useRouter();
  const { workspace, draft } = useDraftStore();
  return useMemo(() => {
    const destinations: Destination[] = routes.map(([href, label, icon]) => ({
      icon,
      href,
      label,
      group: "Pages",
    }));
    destinations.push({
      href: "/config?view=transfer",
      label: "Import and export",
      group: "Pages",
    });
    for (const [href, label] of [
      ["/experiments?new=1", "New experiment"],
      ["/rulesets?new=1", "New rule set"],
      ["/blocks?new=1", "New block"],
      ["/rulesets?check=1", "Check an offer"],
      ["/config?view=source", "Source JSON"],
    ] as const)
      destinations.push({
        href,
        label,
        group: "Actions",
        icon: label.startsWith("New") ? Plus : Search,
      });
    const profile = workspace && applyStagedDraft(workspace.profile, draft);
    const host = profile?.["host"];
    const store = isObject(host) ? str(host["shopDomain"]) : "";
    if (profile)
      for (const [path, group, entries] of [
        ["/experiments", "Experiments", experimentsOf],
        ["/rulesets", "Offer rules", rulesetsOf],
        ["/blocks", "Blocks", blocksOf],
        ["/promos", "Promos", promosOf],
        ["/surveys", "Surveys", surveysOf],
        ["/landing-pages", "Landing pages", landingPagesOf],
      ] as const)
        for (const entry of entries(profile)) {
          const key = str(entry[path === "/rulesets" ? "id" : "key"]);
          if (key)
            destinations.push({
              key,
              icon: routes.find(([href]) => href === path)?.[2] ?? FileText,
              detail: path === "/experiments" ? statusLabel(str(entry["status"])) : group,
              hint: locationLabel(str(entry["surface"])),
              label: recordName(entry, profile) || key,
              group,
              href:
                path === "/experiments"
                  ? experimentEditHref(key)
                  : path + "?edit=" + encodeURIComponent(key),
            });
        }
    const search: AppSearch = {
      label: "Search Convert",
      showScope: true,
      onSearchApp(query) {
        const term = query.trim().toLowerCase();
        return destinations
          .filter(({ label, key, group }) =>
            !term
              ? group === "Actions"
              : [label, key].some((value) => value?.toLowerCase().includes(term)),
          )
          .map(({ label, href, group, detail, hint, icon = FileText }) => ({
            id: href,
            icon: createElement(icon, { size: 16 }),
            detail,
            hint: hint || hints[href],
            label,
            group: term ? group : "Do",
            onSelect: () => {
              requestLeave(() => router.push(workspaceHref(href, embedded, opened)));
            },
          }));
      },
    };
    return { search, store, shopify: isObject(host) && host["adapter"] === "shopify" };
  }, [routes, workspace, draft, embedded, router, opened]);
}
