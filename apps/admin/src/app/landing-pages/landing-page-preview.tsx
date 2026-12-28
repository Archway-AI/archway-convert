"use client";
import { ArchwayBrandKitV1Schema, brandKitCssVars } from "@archwayai/convert-config/schema";
import { Badge, Button } from "@archwayai/ui/ui";
import type { CSSProperties, ReactNode } from "react";
import { objects, str, type Json } from "../config/promo-builder";
import { DevicePreview } from "../device-preview";
import { readLandingPage } from "./describe";

const targetingLabels = [
  ["utmSources", "UTM sources"],
  ["utmCampaigns", "UTM campaigns"],
  ["countries", "Countries"],
  ["customerTags", "Customer tags"],
] as const;

/** One landing page as shoppers meet it. `profile` names the rule set and experiment it uses. */
export function LandingPagePreview({
  entry,
  profile,
  domain,
  details,
}: {
  details?: ReactNode;
  entry: Json;
  profile: Json;
  domain: string;
}) {
  const rawBrandKit = entry["brandKit"];
  const parsedRawBrandKit =
    rawBrandKit !== undefined ? ArchwayBrandKitV1Schema.safeParse(rawBrandKit) : null;
  const hasValidCustomRawBrandKit =
    parsedRawBrandKit?.success === true && parsedRawBrandKit.data.mode !== "auto_theme";
  const normalizedEntry =
    rawBrandKit !== undefined && !hasValidCustomRawBrandKit
      ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "brandKit"))
      : entry;
  const page = readLandingPage(normalizedEntry);
  const parsedBrandKit =
    page?.brandKit !== undefined ? ArchwayBrandKitV1Schema.safeParse(page.brandKit) : null;
  const customBrandKit =
    parsedBrandKit?.success && parsedBrandKit.data.mode !== "auto_theme"
      ? parsedBrandKit.data
      : undefined;
  const brandKitStyle = customBrandKit
    ? (brandKitCssVars(customBrandKit) as CSSProperties)
    : undefined;
  const nameOf = (list: string, id: string, key: string) =>
    str(objects(profile[list]).find((item) => item[id] === key)?.["name"]) || "Unavailable";
  const targeting = targetingLabels.flatMap(([field, label]) => {
    const values = page?.targeting[field];
    return values?.length ? [`${label}: ${values.join(", ")}`] : [];
  });
  return (
    <DevicePreview
      title="Preview"
      beforePreview={details}
      notice={
        page?.enabled === false
          ? { badge: "Draft", text: "Shoppers cannot visit this page until you set it to Live." }
          : undefined
      }
      nav={
        page && (
          <div className="sr-only">
            {domain}/pages/{page.slug}
          </div>
        )
      }
    >
      {page && (
        <div
          className="preview-page"
          data-brand-kit={customBrandKit ? "custom" : "auto"}
          data-brand-density={customBrandKit?.shape.density}
          data-brand-scale={customBrandKit?.typography.scale}
          style={brandKitStyle}
        >
          <h3>{page.title}</h3>
          <div className="sr-only">
            {targeting.length > 0 && (
              <p className="row">
                {targeting.map((line) => (
                  <Badge key={line}>{line}</Badge>
                ))}
              </p>
            )}
            {page.experimentKey && (
              <p className="muted">
                Split test: {nameOf("experiments", "key", page.experimentKey)}
              </p>
            )}
            {page.rulesetKey && (
              <p className="muted">Rule set: {nameOf("rulesets", "id", page.rulesetKey)}</p>
            )}
          </div>
          {page.offerBindings.length ? (
            <div className={details ? "preview-offers theme-products" : "preview-offers"}>
              <p className="sr-only">Product names are unavailable.</p>
              {(details ? page.offerBindings.slice(0, 1) : page.offerBindings).map((binding) => (
                <div className="preview-offer-card" key={binding.slotKey}>
                  <span className="preview-image" aria-hidden="true" />
                  <div>
                    <strong>
                      Variant {binding.variantId.replace(/^gid:\/\/shopify\/ProductVariant\//, "")}
                    </strong>
                    {binding.badge && <p className="muted">{binding.badge}</p>}
                  </div>
                  <Button variant="secondary" disabled>
                    Add to bag
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">No offer slots yet.</p>
          )}
        </div>
      )}
    </DevicePreview>
  );
}
