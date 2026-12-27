"use client";
import {
  isAstHexColor,
  parseSampledThemeBrandKit,
  validateBrandKitContrast,
} from "@archwayai/convert-config/schema";
import { Badge, Button } from "@archwayai/ui/ui";
import { useState } from "react";
import { Choice, Text, Toggle } from "../config/form-fields";
import {
  brandKitFormPatch,
  buildLandingPageEntry,
  hasBrandKitLogoAssets,
  hasCommaValue,
  landingPageAdvancedSettings,
  landingPageDefaults,
  landingPageFormFromEntry,
  tryBuildFormBrandKit,
  uniqueSlug,
  type LandingPageForm,
  type OfferBindingRow,
} from "../config/landing-page-builder";
import { isObject, list, objects, str, uniqueKey, type Json } from "../config/promo-builder";
import { landingPagesOf } from "../draft-store";
import {
  EntryEditor,
  entryOptions,
  experimentOptions,
  RowList,
  rulesetOptions,
  type EntryKind,
  type FieldsProps,
  type Workspace,
} from "../entry-editor";
import { landingPageEditHref } from "./describe";
import { LandingPagePreview } from "./landing-page-preview";

const landingPageKind: EntryKind<LandingPageForm> = {
  domain: "landingPages",
  noun: "landing page",
  listLabel: "Landing pages",
  listHref: "/landing-pages",
  editHref: landingPageEditHref,
  entriesOf: landingPagesOf,
  build: (existing, form) => buildLandingPageEntry(existing, form),
  // A slot that still needs its variant or a color pair below contrast should not freeze the preview.
  buildPreview: (existing, form) =>
    buildLandingPageEntry(
      existing,
      {
        ...form,
        offerBindings: form.offerBindings.filter(({ variantId }) => variantId.trim()),
      },
      { enforceBrandKitContrast: false },
    ),
  fromEntry: landingPageFormFromEntry,
  advanced: landingPageAdvancedSettings,
  blank: (entries) => ({
    ...landingPageDefaults,
    key: uniqueKey(
      landingPageDefaults.key,
      entries.map((entry) => str(entry["key"])),
    ),
    slug: uniqueSlug(
      landingPageDefaults.slug,
      entries.map((entry) => str(entry["slug"])),
    ),
  }),
  clash: ({ slug }, others) => {
    const owner = others.find((entry) => entry["slug"] === slug.trim());
    return owner
      ? `Landing page ${str(owner["key"])} already uses the path ${slug.trim()}. Choose another path.`
      : null;
  },
};

const newBinding: OfferBindingRow = { slotKey: "", variantId: "", badge: "" };

/** Only experiments made for landing pages can run on one. */
const pageExperiments = (profile: Json) =>
  objects(profile["experiments"]).filter((experiment) => experiment["surface"] === "landing_page");

/** One comma separated list, or the saved values when that text could not hold them. */
function TargetingField({
  label,
  field,
  form,
  set,
  current,
}: Pick<FieldsProps<LandingPageForm>, "form" | "set" | "current"> & {
  label: string;
  field: Parameters<typeof hasCommaValue>[1];
}) {
  if (!hasCommaValue(current, field))
    return <Text label={label} value={form[field]} onChange={set(field)} />;
  const targeting = current?.["targeting"];
  const values = isObject(targeting) ? list(targeting[field]) : [];
  return (
    <p className="muted">
      {label}: {values.map((value) => `"${str(value)}"`).join(", ")}. Saved values contain commas.
      Edit this list in Source JSON to avoid splitting them.
    </p>
  );
}

const TYPOGRAPHY_SCALES = [
  ["compact", "Compact"],
  ["balanced", "Balanced"],
  ["editorial", "Editorial"],
] as const;

const SHAPE_DENSITIES = [
  ["tight", "Tight"],
  ["normal", "Normal"],
  ["airy", "Airy"],
] as const;

function BrandKitFields({
  form,
  set,
  change,
  current,
}: Pick<FieldsProps<LandingPageForm>, "form" | "set" | "change" | "current">) {
  const [importJson, setImportJson] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);

  const builtKit =
    form.brandKitMode === "custom" ? tryBuildFormBrandKit(form, current?.["brandKit"]) : null;
  const contrast = builtKit?.ok ? validateBrandKitContrast(builtKit.brandKit) : null;
  const failingPairs = contrast ? contrast.pairs.filter((pair) => !pair.pass) : [];
  const minRatio = contrast ? Math.min(...contrast.pairs.map((pair) => pair.ratio)) : 0;
  const hasSavedLogoAssets = hasBrandKitLogoAssets(current);

  function importThemeTokens() {
    const result = parseSampledThemeBrandKit(importJson);
    if (!result.ok) {
      setImportError(result.message);
      setImportSuccess(null);
      return;
    }
    setImportError(null);
    setImportSuccess("Imported live theme tokens into Custom Brand Kit.");
    change(brandKitFormPatch(result.brandKit));
  }

  const swatches = [
    ["Background", form.brandBg],
    ["Surface", form.brandSurface],
    ["Text", form.brandFg],
    ["Muted text", form.brandMutedFg],
    ["Accent", form.brandAccent],
    ["Accent text", form.brandAccentFg],
    ["Border", form.brandBorder],
  ] as const;

  return (
    <fieldset className="brand-kit-fields">
      <legend>Theme &amp; brand styling</legend>
      <div className="brand-kit-mode" role="radiogroup" aria-label="Theme mode">
        <label className="brand-kit-radio">
          <input
            type="radio"
            name="brand-kit-mode"
            value="auto_theme"
            checked={form.brandKitMode === "auto_theme"}
            onChange={() => set("brandKitMode")("auto_theme")}
          />
          Match store theme CSS (Auto)
        </label>
        <label className="brand-kit-radio">
          <input
            type="radio"
            name="brand-kit-mode"
            value="custom"
            checked={form.brandKitMode === "custom"}
            onChange={() => set("brandKitMode")("custom")}
          />
          Custom Brand Kit
        </label>
      </div>
      {form.brandKitMode === "auto_theme" ? (
        <>
          <p className="muted">
            The storefront automatically matches your store&apos;s theme colors, fonts, and button
            radius with zero manual CSS.
          </p>
          {hasSavedLogoAssets && (
            <p className="warning" role="status">
              Switching to Auto removes the saved custom Brand Kit, including its logo assets.
            </p>
          )}
        </>
      ) : (
        <>
          <div className="brand-kit-contrast" role="status" aria-live="polite">
            {contrast ? (
              contrast.ok ? (
                <Badge tone="ok">WCAG 2.1 AA pass (min {minRatio.toFixed(2)}:1)</Badge>
              ) : (
                <>
                  <Badge tone="warn">WCAG 2.1 AA contrast issue</Badge>
                  <span className="muted">
                    Below 4.5:1:{" "}
                    {failingPairs
                      .map((pair) => `${pair.pair} ${pair.ratio.toFixed(2)}:1`)
                      .join(", ")}
                  </span>
                </>
              )
            ) : (
              <Badge tone="warn">Enter valid hex colors to check WCAG 2.1 AA contrast</Badge>
            )}
            <span className="brand-kit-swatches" aria-hidden="true">
              {swatches.map(([label, hex]) => (
                <span
                  key={label}
                  className="brand-kit-swatch"
                  title={`${label}: ${hex}`}
                  style={isAstHexColor(hex.trim()) ? { backgroundColor: hex.trim() } : undefined}
                />
              ))}
            </span>
          </div>
          <div className="row">
            <Text
              label="Background (bg)"
              placeholder="#ffffff"
              value={form.brandBg}
              onChange={set("brandBg")}
            />
            <Text
              label="Surface (surface)"
              placeholder="#f8fafc"
              value={form.brandSurface}
              onChange={set("brandSurface")}
            />
            <Text
              label="Text (fg)"
              placeholder="#111827"
              value={form.brandFg}
              onChange={set("brandFg")}
            />
            <Text
              label="Muted text (mutedFg)"
              placeholder="#4b5563"
              value={form.brandMutedFg}
              onChange={set("brandMutedFg")}
            />
            <Text
              label="Accent (accent)"
              placeholder="#1d4ed8"
              value={form.brandAccent}
              onChange={set("brandAccent")}
            />
            <Text
              label="Accent text (accentFg)"
              placeholder="#ffffff"
              value={form.brandAccentFg}
              onChange={set("brandAccentFg")}
            />
            <Text
              label="Border (border)"
              placeholder="#e5e7eb"
              value={form.brandBorder}
              onChange={set("brandBorder")}
            />
          </div>
          <div className="row">
            <Text
              label="Display font"
              placeholder="Instrument Sans, system-ui, sans-serif"
              value={form.brandDisplayFont}
              onChange={set("brandDisplayFont")}
            />
            <Text
              label="Body font"
              placeholder="Instrument Sans, system-ui, sans-serif"
              value={form.brandBodyFont}
              onChange={set("brandBodyFont")}
            />
            <Choice
              label="Typography scale"
              value={form.brandTypographyScale}
              options={TYPOGRAPHY_SCALES}
              onChange={set("brandTypographyScale")}
            />
          </div>
          <div className="row">
            <Text
              label="Card radius (px)"
              type="number"
              placeholder="0-32"
              value={form.brandRadiusCardPx}
              onChange={set("brandRadiusCardPx")}
            />
            <Text
              label="Button radius (px)"
              type="number"
              placeholder="0-999"
              value={form.brandRadiusButtonPx}
              onChange={set("brandRadiusButtonPx")}
            />
            <Choice
              label="Spacing density"
              value={form.brandShapeDensity}
              options={SHAPE_DENSITIES}
              onChange={set("brandShapeDensity")}
            />
          </div>
          <details className="brand-kit-import">
            <summary>Import live theme JSON</summary>
            <p className="muted">
              Paste JSON sampled from <code>window.ArchwayConvertTheme.sample()</code> on your live
              storefront to populate your Brand Kit.
            </p>
            <label>
              Sampled theme JSON
              <textarea
                rows={4}
                spellCheck={false}
                placeholder='{"colors":{"bg":"#ffffff","surface":"#f8fafc","fg":"#111827","mutedFg":"#4b5563","accent":"#1d4ed8","accentFg":"#ffffff","border":"#e5e7eb"},"typography":{"displayFont":"Inter, sans-serif","bodyFont":"Inter, sans-serif"},"shape":{"radiusCardPx":12,"radiusButtonPx":8}}'
                value={importJson}
                onChange={(event) => {
                  setImportJson(event.target.value);
                  if (importError) setImportError(null);
                  if (importSuccess) setImportSuccess(null);
                }}
              />
            </label>
            <div className="actions">
              <Button type="button" variant="secondary" onClick={importThemeTokens}>
                Import theme tokens
              </Button>
            </div>
            {importError && (
              <p className="warning" role="alert">
                {importError}
              </p>
            )}
            {importSuccess && (
              <p className="muted" role="status">
                {importSuccess}
              </p>
            )}
          </details>
        </>
      )}
    </fieldset>
  );
}

function LandingPageFields({
  form,
  set,
  change,
  creating,
  current,
  profile,
  domain,
}: FieldsProps<LandingPageForm> & { domain: string }) {
  const targeting = { form, set, current };
  return (
    <>
      <div className="row">
        <Toggle label="Live" checked={form.enabled} onChange={set("enabled")} />
        {creating && <Text label="Page key" value={form.key} onChange={set("key")} />}
        <Text label="Title" value={form.title} onChange={set("title")} />
        <Text label="Page path" value={form.slug} onChange={set("slug")} />
        <p className="muted page-address">
          {domain}/{form.slug}
        </p>
        <Choice
          label="Ruleset"
          value={form.rulesetKey}
          options={entryOptions(rulesetOptions(profile), form.rulesetKey, "None")}
          onChange={set("rulesetKey")}
        />
        <Choice
          label="Experiment"
          value={form.experimentKey}
          options={entryOptions(
            experimentOptions(pageExperiments(profile)),
            form.experimentKey,
            "None",
          )}
          onChange={set("experimentKey")}
        />
      </div>
      <RowList
        legend="Offer slots"
        noun="offer slot"
        rows={form.offerBindings}
        blank={newBinding}
        onChange={set("offerBindings")}
      >
        {(binding, change) => (
          <>
            <Text
              label="Slot key"
              value={binding.slotKey}
              onChange={(slotKey) => change({ slotKey })}
            />
            <Text
              label="Variant ID"
              value={binding.variantId}
              onChange={(variantId) => change({ variantId })}
            />
            <Text
              label="Badge (optional)"
              value={binding.badge}
              onChange={(badge) => change({ badge })}
            />
          </>
        )}
      </RowList>
      <h3>Targeting</h3>
      <p className="muted">Separate values with commas. Leave a field blank to include everyone.</p>
      <div className="row">
        <TargetingField label="UTM sources" field="utmSources" {...targeting} />
        <TargetingField label="UTM campaigns" field="utmCampaigns" {...targeting} />
        <Text
          label="Countries"
          placeholder="US, CA"
          value={form.countries}
          onChange={set("countries")}
        />
        <TargetingField label="Customer tags" field="customerTags" {...targeting} />
      </div>
      <h3>Content references</h3>
      <div className="row">
        <Text label="CMS document" value={form.cmsDocumentRef} onChange={set("cmsDocumentRef")} />
        <Text
          label="MDX blocks (optional)"
          value={form.mdxBlocksRef}
          onChange={set("mdxBlocksRef")}
        />
      </div>
      <BrandKitFields form={form} set={set} change={change} current={current} />
    </>
  );
}

/** The focused editor for one landing page. A missing `editKey` starts a new one. */
export function LandingPageEditor(props: {
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  const domain = props.shopDomain ?? "example.com";
  return (
    <EntryEditor
      {...props}
      kind={landingPageKind}
      renderFields={(fields) => <LandingPageFields {...fields} domain={domain} />}
      renderPreview={(entry, _form, profile) => (
        <LandingPagePreview entry={entry} profile={profile} domain={domain} />
      )}
    />
  );
}
