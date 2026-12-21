"use client";
import { Choice, Text, Toggle } from "../config/form-fields";
import {
  buildLandingPageEntry,
  hasCommaValue,
  landingPageAdvancedSettings,
  landingPageDefaults,
  landingPageFormFromEntry,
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
  build: buildLandingPageEntry,
  // A slot that still needs its variant should not hide the rest of the page.
  buildPreview: (existing, form) =>
    buildLandingPageEntry(existing, {
      ...form,
      offerBindings: form.offerBindings.filter(({ variantId }) => variantId.trim()),
    }),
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

function LandingPageFields({
  form,
  set,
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
