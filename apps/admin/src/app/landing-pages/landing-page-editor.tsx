"use client";
import { Disclosure } from "@archwayai/ui/ui";
import {
  contrastRatio,
  parseSampledThemeBrandKit,
  validateBrandKitContrast,
} from "@archwayai/convert-config/schema";
import { Badge, Button, Card, RadioGroup } from "@archwayai/ui/ui";
import { createPortal } from "react-dom";
import { TriangleAlert, Upload, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Choice, Text } from "../config/form-fields";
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
      ? `This path is already in use. Landing page ${str(owner["key"])} uses /pages/${slug.trim()}.`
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
  active,
  contrastTarget,
}: Pick<FieldsProps<LandingPageForm>, "form" | "set" | "change" | "current"> & {
  active: boolean;
  contrastTarget: HTMLDivElement | null;
}) {
  const [importJson, setImportJson] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);

  const builtKit =
    form.brandKitMode === "custom" ? tryBuildFormBrandKit(form, current?.["brandKit"]) : null;
  const contrast = builtKit?.ok ? validateBrandKitContrast(builtKit.brandKit) : null;
  const darkText = builtKit?.ok && contrastRatio("#000000", builtKit.brandKit.colors.accent) >= 4.5;
  const failingPairs = contrast ? contrast.pairs.filter((pair) => !pair.pass) : [];
  const minRatio = contrast ? Math.min(...contrast.pairs.map((pair) => pair.ratio)) : 0;
  const kit = current?.["brandKit"];
  const hasCustomColors = isObject(kit) && kit["mode"] === "custom";
  const hasSavedLogoAssets = hasBrandKitLogoAssets(current);

  function importThemeTokens() {
    const result = parseSampledThemeBrandKit(importJson);
    if (!result.ok) {
      setImportError(
        result.message.startsWith("Malformed JSON")
          ? "Paste a complete theme sample."
          : result.message,
      );
      setImportSuccess(null);
      return;
    }
    setImportError(null);
    setImportSuccess("Sampled colors loaded");
    change(brandKitFormPatch(result.brandKit));
  }

  const contrastNotice = (
    <>
      <div className="brand-kit-contrast" role="status" aria-live="polite">
        {contrast ? (
          contrast.ok ? (
            <Badge tone="ok">
              Text is easy to read
              <span className="sr-only"> WCAG 2.1 AA pass (min {minRatio.toFixed(2)}:1)</span>
            </Badge>
          ) : (
            <>
              <TriangleAlert aria-hidden="true" size={16} />
              <strong role="alert">
                {failingPairs.some(({ pair }) => pair === "accentFg/accent")
                  ? "Button text is hard to read"
                  : "Text is hard to read"}
                <span className="sr-only">WCAG 2.1 AA contrast issue</span>
              </strong>
              <span className="muted contrast-ratio">
                {failingPairs
                  .map(({ pair, ratio }) => {
                    const [fg, bg] =
                      pair === "accentFg/accent"
                        ? [form.brandAccentFg, form.brandAccent]
                        : [pair === "fg/bg" ? form.brandFg : form.brandMutedFg, form.brandBg];
                    const text =
                      fg.toLowerCase() === "#ffffff"
                        ? "White"
                        : fg.toLowerCase() === "#000000"
                          ? "Black"
                          : fg;
                    return `${text} on ${bg} is ${Number(ratio.toFixed(2))} to 1.`;
                  })
                  .join(" ")}{" "}
                It needs 4.5 to 1.
              </span>
            </>
          )
        ) : (
          <Badge tone="warn">Enter valid hex colors to check WCAG 2.1 AA contrast</Badge>
        )}
      </div>
      {contrast && !contrast.ok && (
        <>
          {failingPairs.some(({ pair }) => pair === "accentFg/accent") && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => set("brandAccentFg")(darkText ? "#000000" : "#ffffff")}
            >
              Use {darkText ? "dark" : "light"} button text
            </Button>
          )}
        </>
      )}
    </>
  );
  const fields = (
    <fieldset className="brand-kit-fields">
      <legend className="sr-only">Theme</legend>
      <RadioGroup
        legend="Theme mode"
        name="brand-kit-mode"
        value={form.brandKitMode}
        options={[
          { value: "auto_theme", label: "Match the store theme" },
          { value: "custom", label: "Set my own colors" },
        ]}
        onValueChange={(mode) => set("brandKitMode")(mode === "custom" ? "custom" : "auto_theme")}
      />
      {form.brandKitMode === "auto_theme" ? (
        <>
          <p className="muted">
            The storefront automatically matches your store&apos;s theme colors, fonts, and button
            radius with zero manual CSS.
          </p>
          {hasSavedLogoAssets ? (
            <p className="warning" role="status">
              Switching to Auto removes the saved custom Brand Kit, including its logo assets.
            </p>
          ) : hasCustomColors ? (
            <p className="warning" role="status">
              Publishing removes the saved custom colors.
            </p>
          ) : null}
        </>
      ) : (
        <>
          <div className="theme-swatches" aria-hidden="true">
            {[
              form.brandBg,
              form.brandSurface,
              form.brandFg,
              form.brandMutedFg,
              form.brandAccent,
              form.brandAccentFg,
            ].map((color, index) => (
              <span
                key={index}
                style={{ backgroundColor: /^#[0-9a-f]{6}$/i.test(color) ? color : undefined }}
              />
            ))}
          </div>
          <p className="muted">
            Match the store theme removes custom colors and saved logo assets when published.
          </p>
          {active && contrastTarget ? createPortal(contrastNotice, contrastTarget) : contrastNotice}
          <div className="row">
            <Text
              label="Background"
              placeholder="#ffffff"
              value={form.brandBg}
              onChange={set("brandBg")}
            />
            <Text
              label="Surface"
              placeholder="#f8fafc"
              value={form.brandSurface}
              onChange={set("brandSurface")}
            />
            <Text
              label="Text"
              placeholder="#111827"
              value={form.brandFg}
              onChange={set("brandFg")}
            />
            <Text
              label="Muted text"
              placeholder="#4b5563"
              value={form.brandMutedFg}
              onChange={set("brandMutedFg")}
            />
            <Text
              label="Accent"
              placeholder="#1d4ed8"
              value={form.brandAccent}
              onChange={set("brandAccent")}
            />
            <Text
              label="Accent text"
              placeholder="#ffffff"
              value={form.brandAccentFg}
              onChange={set("brandAccentFg")}
            />
          </div>
          <div className="row">
            <Text
              label="Heading font"
              placeholder="Instrument Sans"
              value={form.brandDisplayFont.split(",")[0]!.replace(/^["']|["']$/g, "")}
              onChange={set("brandDisplayFont")}
            />
            <Text
              label="Body font"
              placeholder="Instrument Sans"
              value={form.brandBodyFont.split(",")[0]!.replace(/^["']|["']$/g, "")}
              onChange={set("brandBodyFont")}
            />
            <Text
              label="Border"
              placeholder="#e5e7eb"
              value={form.brandBorder}
              onChange={set("brandBorder")}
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
              label="Card corners (px)"
              type="number"
              placeholder="0-32"
              value={form.brandRadiusCardPx}
              onChange={set("brandRadiusCardPx")}
            />
            <Text
              label="Button corners (px)"
              type="number"
              placeholder="0-999"
              value={form.brandRadiusButtonPx}
              onChange={set("brandRadiusButtonPx")}
            />
            <Choice
              label="Density"
              value={form.brandShapeDensity}
              options={SHAPE_DENSITIES}
              onChange={set("brandShapeDensity")}
            />
          </div>
          <Disclosure
            className="brand-kit-import"
            summary={
              <span>
                <Upload size={14} aria-hidden="true" />
                Paste sampled theme
              </span>
            }
          >
            <Disclosure summary="For developers" openOnError>
              <label>
                Sampled theme JSON
                <textarea
                  rows={1}
                  aria-invalid={!!importError}
                  spellCheck={false}
                  placeholder='{"colors":{"bg":"#ffffff","surface":"#f8fafc","fg":"#111827","mutedFg":"#4b5563","accent":"#1d4ed8","accentFg":"#ffffff","border":"#e5e7eb"},"typography":{"displayFont":"Instrument Sans, sans-serif","bodyFont":"Instrument Sans, sans-serif"},"shape":{"radiusCardPx":12,"radiusButtonPx":8}}'
                  value={importJson}
                  onChange={(event) => {
                    setImportJson(event.target.value);
                    if (importError) setImportError(null);
                    if (importSuccess) setImportSuccess(null);
                  }}
                />
              </label>

              {importError && (
                <p className="field-error" role="alert">
                  {importError}
                </p>
              )}
              {importSuccess && (
                <Badge tone="ok" role="status">
                  {importSuccess}
                </Badge>
              )}
              <Button
                type="button"
                variant="secondary"
                disabled={!!importError || !importJson.trim()}
                onClick={importThemeTokens}
              >
                Import colors
              </Button>
            </Disclosure>
          </Disclosure>
        </>
      )}
    </fieldset>
  );

  return (
    <>
      {!active && importError && (
        <p className="warning" role="alert">
          {importError}
        </p>
      )}
      <div hidden={!active}>
        <Card className="edit-card">
          <h2 id="landing-look-and-colors" className="card-heading" tabIndex={-1}>
            Theme
          </h2>
          {fields}
        </Card>
      </div>
    </>
  );
}

function LandingPageFields({
  pathWarning,
  contrastTarget,
  form,
  set,
  change,
  current,
  profile,
  domain,
  look,
}: FieldsProps<LandingPageForm> & {
  domain: string;
  look: boolean;
  contrastTarget: HTMLDivElement | null;
}) {
  const targeting = { form, set, current };
  const editor = (
    <>
      <Card className="edit-card">
        <div className="card-heading between">
          <h2>Page</h2>
          <Button
            type="button"
            variant="ghost"
            role="switch"
            aria-label="Live"
            aria-checked={form.enabled}
            title={form.enabled ? "Set this page to Draft" : "Set this page to Live"}
            onClick={() => set("enabled")(!form.enabled)}
          >
            <Badge tone={form.enabled ? "ok" : "neutral"}>{form.enabled ? "Live" : "Draft"}</Badge>
          </Button>
        </div>

        <Text label="Title" value={form.title} onChange={set("title")} />
        <Text
          prefix="/pages/"
          label="Page path"
          value={form.slug}
          invalid={!!pathWarning}
          onChange={set("slug")}
        />
        {pathWarning}
        <p className="muted page-address">
          {domain ? `https://${domain}/pages/${form.slug}` : "Not known"}
        </p>
        <div className="row">
          <Choice
            label="Rule set"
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
      </Card>
      <Card className="edit-card offers-card">
        <div className="card-heading between">
          <h2>Offers on the page</h2>
          <Button
            variant="secondary"
            onClick={() => set("offerBindings")([...form.offerBindings, newBinding])}
          >
            Add offer
          </Button>
        </div>
        {form.offerBindings.some((row) => row.variantId) && (
          <p className="muted">Product names are unavailable.</p>
        )}
        <table aria-label="Offers on the page">
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col">Badge</th>
              <th scope="col">
                <span className="sr-only">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {form.offerBindings.map((binding, index) => {
              const changeBinding = (patch: Partial<OfferBindingRow>) =>
                set("offerBindings")(form.offerBindings.with(index, { ...binding, ...patch }));
              return (
                <tr key={index}>
                  <td>
                    {" "}
                    <div className="row">
                      {" "}
                      <Text
                        label="Slot key"
                        invalid={!binding.slotKey.trim()}
                        value={binding.slotKey}
                        onChange={(slotKey) => changeBinding({ slotKey })}
                      />
                      <Text
                        label="Variant ID"
                        invalid={!binding.variantId.trim()}
                        value={binding.variantId}
                        onChange={(variantId) => changeBinding({ variantId })}
                      />
                    </div>
                  </td>
                  <td>
                    <Text
                      label="Badge (optional)"
                      value={binding.badge}
                      onChange={(badge) => changeBinding({ badge })}
                    />
                  </td>
                  <td>
                    <Button
                      variant="ghost"
                      aria-label={`Remove offer slot ${index + 1}`}
                      onClick={() => set("offerBindings")(form.offerBindings.toSpliced(index, 1))}
                    >
                      <X size={14} />
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
      <Card className="edit-card">
        <h3 className="card-heading">Who it is for</h3>
        <p className="muted">
          Separate values with commas. Leave a field blank to include everyone.
        </p>
        <div className="landing-target-fields">
          <TargetingField label="Link sources" field="utmSources" {...targeting} />
          <TargetingField label="Link campaigns" field="utmCampaigns" {...targeting} />
          <Text
            label="Countries"
            placeholder="US, CA"
            value={form.countries}
            onChange={set("countries")}
          />
          <TargetingField label="Customer tags" field="customerTags" {...targeting} />
        </div>
      </Card>
    </>
  );
  return (
    <>
      <div className="landing-page-fields" hidden={look}>
        {editor}
      </div>
      <BrandKitFields
        form={form}
        set={set}
        change={change}
        current={current}
        active={look}
        contrastTarget={contrastTarget}
      />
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
  const domain = props.shopDomain ?? "";
  const [contrastTarget, setContrastTarget] = useState<HTMLDivElement | null>(null);
  const [look, setLook] = useState(false);
  const closeLook = useCallback(() => setLook(false), []);
  useEffect(() => {
    if (look) document.getElementById("landing-look-and-colors")?.focus({ preventScroll: true });
  }, [look]);
  return (
    <EntryEditor
      {...props}
      kind={landingPageKind}
      {...(look ? { subpage: { title: "Look and colors", onBack: closeLook } } : {})}
      headerActions={
        !look && (
          <Button variant="secondary" onClick={() => setLook(true)}>
            Look and colors
          </Button>
        )
      }
      renderTechnical={({ form, set, creating }) => (
        <>
          {creating && <Text label="Page ID" value={form.key} onChange={set("key")} />}{" "}
          <div className="row">
            <Text
              label="Store content document"
              value={form.cmsDocumentRef}
              onChange={set("cmsDocumentRef")}
            />
            <Text
              label="Custom content blocks (optional)"
              value={form.mdxBlocksRef}
              onChange={set("mdxBlocksRef")}
            />
          </div>
        </>
      )}
      renderFields={(fields) => (
        <LandingPageFields
          {...fields}
          domain={domain}
          look={look}
          contrastTarget={contrastTarget}
        />
      )}
      renderPreview={(entry, _form, profile) => (
        <LandingPagePreview
          details={look ? <div ref={setContrastTarget} /> : null}
          entry={entry}
          profile={profile}
          domain={domain}
        />
      )}
    />
  );
}
