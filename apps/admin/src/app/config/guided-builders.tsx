"use client";

import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { maySwitchTabs, useUnsavedEdits } from "../leave";
import { profileBlockTitle, readBlock } from "../blocks/describe";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { breakTiers, isSimpleBundle, OFFER_BLOCK_TYPES } from "./block-builder";
import {
  blockChoices,
  buildExperiment,
  experimentDefaults,
  experimentFormFromEntry,
  experimentStatuses,
  standardArms,
  surfaces,
} from "./experiment-builder";
import {
  Choice,
  OptionRows,
  placementKinds,
  PromoFields,
  CountdownFields,
  PromoExtras,
  PromoTriggerFields,
  Text,
  Toggle,
} from "./form-fields";
import {
  buildPromo,
  entries,
  fail,
  failed,
  findEntry,
  isObject,
  MALFORMED_MESSAGE,
  objects,
  promoDefaults,
  promoFormFromEntry,
  readDraft,
  splitList,
  str,
  upsert,
  wholeNumber,
  type Built,
  type Failure,
  type Json,
} from "./promo-builder";
import {
  buildSurvey,
  isChoice,
  questionTypes,
  surveyDefaults,
  surveyFormFromEntry,
} from "./survey-builder";

export {
  buildExperiment,
  checkoutBindableBlocks,
  experimentDefaults,
  experimentFormFromEntry,
  experimentStatuses,
  standardArms,
  surfaces,
  type ExperimentForm,
} from "./experiment-builder";
export {
  buildPromo,
  MALFORMED_MESSAGE,
  promoDefaults,
  promoFormFromEntry,
  readDraft,
  type Built,
  type PromoForm,
} from "./promo-builder";
export {
  buildSurvey,
  buildSurveyEntry,
  duplicateSurvey,
  hasSurveyList,
  isChoice,
  questionTypes,
  surveyAdvancedSettings,
  surveyDefaults,
  surveyFormFromEntry,
  surveySlots,
  type OptionRow,
  type SurveyForm,
} from "./survey-builder";

export interface OfferForm {
  readonly blockKey: string;
  readonly mode: "bundle" | "breaks";
  readonly parentVariantId: string;
  readonly title: string;
  readonly components: string;
  readonly discountPercent: string;
  readonly tiers: string;
}

export const offerDefaults: OfferForm = {
  blockKey: "",
  mode: "breaks",
  parentVariantId: "",
  title: "",
  components: "",
  discountPercent: "10",
  tiers: "2 items: 10% off, 4 items: 15% off",
};

export function offerBlockKeys(profile: Json | null): string[] {
  if (!profile) return [];
  return entries(profile, "blocks").flatMap((block) =>
    isObject(block) &&
    typeof block["key"] === "string" &&
    typeof block["blockType"] === "string" &&
    OFFER_BLOCK_TYPES.has(block["blockType"])
      ? [block["key"]]
      : [],
  );
}

function bundleId(value: string, label: string): string | Failure {
  const id = value.trim();
  if (!id || id.length > 256) return fail(`Enter ${label}.`);
  return id;
}

export function buildOffer(profile: Json, form: OfferForm): Built {
  const blocks = entries(profile, "blocks");
  const index = offerBlockKeys(profile).includes(form.blockKey)
    ? blocks.findIndex((block) => isObject(block) && block["key"] === form.blockKey)
    : -1;
  const block = blocks[index];
  if (!isObject(block)) return fail("Choose an upsell, cross-sell or add-on block.");
  let next: Json;
  if (form.mode === "breaks") {
    const tiers = breakTiers(
      form.tiers
        .split(",")
        .map((value) => value.trim().replace(/^(\d+) items?:\s*(\d+)% off$/i, "$1:$2"))
        .join(","),
    );
    if (failed(tiers)) return tiers;
    next = { ...block, quantityBreakTiers: tiers };
  } else {
    const parentVariantId = bundleId(form.parentVariantId, "a parent variant ID");
    if (failed(parentVariantId)) return parentVariantId;
    const title = bundleId(form.title, "a bundle title");
    if (failed(title)) return title;
    const ids = splitList(form.components);
    if (!ids.length || ids.some((id) => id.length > 256))
      return fail("List component variant IDs separated by commas.");
    const existing = objects(block["cartTransformBundles"]).find(
      (bundle) => bundle["parentVariantId"] === parentVariantId,
    );
    if (existing && !isSimpleBundle(existing))
      return fail(
        `Bundle ${parentVariantId} uses advanced pricing or quantities. Edit it in Source JSON to avoid losing those settings.`,
      );
    const { discountPercent: _discount, ...saved } = existing ?? {};
    const bundle: Json = {
      ...saved,
      type: "lines_merge",
      parentVariantId,
      title,
      components: ids.map((variantId) => ({ variantId, quantity: 1 })),
    };
    if (form.discountPercent.trim()) {
      const discountPercent = wholeNumber(form.discountPercent, "the bundle discount", 0, 100);
      if (failed(discountPercent)) return discountPercent;
      bundle["discountPercent"] = discountPercent;
    }
    next = upsert(block, "cartTransformBundles", bundle, "parentVariantId");
  }
  return { ok: true, profile: { ...profile, blocks: blocks.with(index, next) } };
}

function useForm<T extends object>(initial: T) {
  const [form, setForm] = useState(initial);
  const [baseline, setBaseline] = useState(initial);
  const dirty = JSON.stringify(form) !== JSON.stringify(baseline);
  useUnsavedEdits(dirty);
  const reset = (next: T) => {
    setBaseline(next);
    setForm(next);
  };
  const canReplace = () => !dirty || window.confirm("Discard unsaved builder edits?");
  const set =
    <K extends keyof T>(key: K) =>
    (value: T[K]) =>
      setForm((current) => ({ ...current, [key]: value }));
  return [form, set, reset, canReplace] as const;
}

type Mode = "create" | "edit";

/** Create and edit state for one keyed collection. Edit always starts from the saved entry. */
function useEntryForm<T extends { readonly key: string }>(
  profile: Json | null,
  collection: string,
  defaults: T,
  fromEntry: (entry: Json) => T,
) {
  const [form, set, setForm, canReplace] = useForm(defaults);
  const [mode, setMode] = useState<Mode>("create");
  const [loaded, setLoaded] = useState("");
  const keys = profile
    ? [
        ...new Set(entries(profile, collection).flatMap((e) => (isObject(e) ? str(e["key"]) : []))),
      ].filter(Boolean)
    : [];
  const entry = findEntry(profile, collection, form.key);
  // Reload when the entry changes underneath the form, so a save never writes back stale values.
  const snapshot = mode === "edit" && entry ? JSON.stringify(entry) : loaded;
  if (snapshot !== loaded) {
    setLoaded(snapshot);
    if (entry) setForm(fromEntry(entry));
  }
  const edit = (key: string, from: Json | null) => {
    const next = findEntry(from, collection, key);
    setMode("edit");
    setLoaded(next ? JSON.stringify(next) : "");
    if (next) setForm(fromEntry(next));
  };
  const problem =
    mode === "create"
      ? entry && `Key ${form.key} already exists. Choose Edit existing to change it.`
      : profile && !entry && "Choose an entry to edit.";
  return {
    form,
    set,
    mode,
    keys,
    entry: mode === "edit" ? entry : undefined,
    edit: (key: string) => {
      if (canReplace()) edit(key, profile);
    },
    saved: (next: Json) => edit(form.key, next),
    chooseMode: (next: Mode) => {
      if (next === mode || !canReplace()) return;
      if (next === "edit") return edit(keys[0] ?? "", profile);
      setMode("create");
      setLoaded("");
      setForm(defaults);
    },
    guard: (build: (profile: Json) => Built): Built | null =>
      profile && (problem ? fail(problem) : build(profile)),
  };
}

function ModePicker({
  mode,
  keys,
  selected,
  entryLabel,
  onMode,
  onSelect,
}: {
  mode: Mode;
  keys: readonly string[];
  selected: string;
  entryLabel: string;
  onMode: (mode: Mode) => void;
  onSelect: (key: string) => void;
}) {
  return (
    <>
      <div className="row" role="group" aria-label="Mode" style={{ marginTop: 16 }}>
        {(
          [
            ["create", "Create new"],
            ["edit", "Edit existing"],
          ] as const
        ).map(([value, label]) => (
          <Button
            key={value}
            variant="secondary"
            aria-pressed={mode === value}
            disabled={value === "edit" && !keys.length}
            style={mode === value ? { borderColor: "var(--color-accent)" } : undefined}
            onClick={() => onMode(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      {mode === "edit" && (
        <>
          <div className="row" style={{ marginTop: 16 }}>
            <Choice
              label={entryLabel}
              value={keys.includes(selected) ? selected : ""}
              options={[
                ...(keys.includes(selected) ? [] : [["", "Choose an entry"] as const]),
                ...keys.map((key) => [key, key] as const),
              ]}
              onChange={onSelect}
            />
          </div>
        </>
      )}
    </>
  );
}

function Submit({
  built,
  disabled,
  label,
  onCommit,
}: {
  built: Built | null;
  disabled: boolean;
  label: string;
  onCommit: (profile: Json) => void;
}) {
  return (
    <>
      {built && !built.ok && (
        <p className="field-error" role="alert">
          {built.message}
        </p>
      )}
      <div className="actions" style={{ marginTop: 20 }}>
        <Button
          variant="secondary"
          disabled={disabled || !built?.ok}
          onClick={() => built?.ok && onCommit(built.profile)}
        >
          {label}
        </Button>
      </div>
    </>
  );
}

interface BuilderProps {
  readonly profile: Json | null;
  readonly disabled: boolean;
  readonly onCommit: (profile: Json, summary: string) => void;
}

function PromoBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const editor = useEntryForm(profile, "promoPlacements", promoDefaults, promoFormFromEntry);
  const { form, set, mode } = editor;
  const built = editor.guard((current) => buildPromo(current, form));
  const hasCartTrigger = objects(editor.entry?.["triggers"])[0]?.["type"] === "cart_value";
  return (
    <>
      <ModePicker
        mode={mode}
        keys={editor.keys}
        selected={form.key}
        entryLabel="Existing placement"
        onMode={editor.chooseMode}
        onSelect={editor.edit}
      />
      <div className="row">
        {mode === "create" && (
          <>
            <Choice
              label="Placement"
              value={form.kind}
              options={placementKinds}
              onChange={set("kind")}
            />
            <Text label="Placement key" value={form.key} onChange={set("key")} />
          </>
        )}
        <Toggle
          label={(form.enabled ?? true) ? "On" : "Off"}
          checked={form.enabled ?? true}
          onChange={set("enabled")}
        />
      </div>
      <PromoFields form={form} set={set} />
      {form.kind === "promo_bar" && <CountdownFields form={form} set={set} />}
      <PromoExtras form={form} set={set} />
      {form.kind === "promo_overlay" && (
        <PromoTriggerFields form={form} set={set} cartTrigger={hasCartTrigger} />
      )}
      <Submit
        built={built}
        disabled={disabled}
        label={mode === "edit" ? "Update placement" : "Add placement"}
        onCommit={(next) => {
          editor.saved(next);
          onCommit(next, `Placement ${form.key} saved`);
        }}
      />
    </>
  );
}

function SurveyBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const editor = useEntryForm(profile, "surveys", surveyDefaults, surveyFormFromEntry);
  const { form, set, mode } = editor;
  const built = editor.guard((current) => buildSurvey(current, form));
  const choice = isChoice(form.questionType);
  return (
    <>
      <ModePicker
        mode={mode}
        keys={editor.keys}
        selected={form.key}
        entryLabel="Existing survey"
        onMode={editor.chooseMode}
        onSelect={editor.edit}
      />
      <div className="row">
        {mode === "create" && <Text label="Survey ID" value={form.key} onChange={set("key")} />}
        <Text label="Prompt" value={form.prompt} onChange={set("prompt")} />
        <Choice
          label="Question type"
          value={form.questionType}
          options={questionTypes}
          onChange={set("questionType")}
        />
        {choice && !form.optionRows && (
          <Text label="Options (comma separated)" value={form.options} onChange={set("options")} />
        )}
        <Text
          label="Incentive coupon code (optional)"
          value={form.couponCode}
          onChange={set("couponCode")}
        />
        <Toggle
          label={(form.enabled ?? true) ? "On" : "Off"}
          checked={form.enabled ?? true}
          onChange={set("enabled")}
        />
      </div>
      {choice && form.optionRows && (
        <OptionRows rows={form.optionRows} onChange={set("optionRows")} />
      )}
      <Submit
        built={built}
        disabled={disabled}
        label={mode === "edit" ? "Update survey" : "Add survey"}
        onCommit={(next) => {
          editor.saved(next);
          onCommit(next, `Survey ${form.key} saved`);
        }}
      />
    </>
  );
}

function blockName(profile: Json | null, key: string) {
  const block = profile && readBlock(findEntry(profile, "blocks", key));
  return profile && block ? profileBlockTitle(block, profile) : key;
}
/** Only variant references from this profile can become bundle lines. A product ID is not a variant. */
export function bundleVariants(profile: Json | null) {
  const ids = new Set<string>();
  function visit(value: unknown, field = "") {
    if (Array.isArray(value)) value.forEach((item) => visit(item, field));
    else if (isObject(value)) for (const [name, child] of Object.entries(value)) visit(child, name);
    else if (
      typeof value === "string" &&
      ["variantId", "variantIds", "parentVariantId", "featuredVariantIds"].includes(field) &&
      value.trim() &&
      !value.includes(",")
    )
      ids.add(value);
  }
  for (const section of ["rulesets", "blocks", "landingPages"]) visit(profile?.[section]);
  return [...ids];
}

function variantLabel(id: string) {
  if (!/^[a-z]+(?:-[a-z]+)+$/.test(id)) return id;
  return id.charAt(0).toUpperCase() + id.slice(1).replaceAll("-", " ");
}
function BundleProducts({
  form,
  variants,
  changeParent,
  changeLines,
  changeTitle,
}: {
  form: OfferForm;
  variants: string[];
  changeTitle: (value: string) => void;
  changeParent: (value: string) => void;
  changeLines: (value: string) => void;
}) {
  const ids = splitList(form.components);
  const choices = [...new Set([...variants, ...ids, form.parentVariantId].filter(Boolean))];
  return (
    <>
      <Choice
        label="Bundle product"
        value={form.parentVariantId}
        options={[
          ["", "Choose a variant"],
          ...choices.map((id) => [id, variantLabel(id)] as const),
        ]}
        onChange={changeParent}
      />
      <Text label="Bundle title" value={form.title} onChange={changeTitle} />
      <div className="bundle-products">
        <span>Bundle products</span>
        <Popover>
          <PopoverTrigger className="between product-select" aria-label="Bundle products">
            {ids.length
              ? new Intl.ListFormat("en").format(ids.map(variantLabel))
              : "Choose variants"}
            <ChevronDown size={15} />
          </PopoverTrigger>
          <PopoverContent className="product-options" align="start">
            {choices.map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={ids.includes(id)}
                  onChange={(event) =>
                    changeLines(
                      (event.target.checked
                        ? [...ids, id]
                        : ids.filter((value) => value !== id)
                      ).join(", "),
                    )
                  }
                />
                {variantLabel(id)}
              </label>
            ))}
            {!choices.length && <p>No variant IDs in these settings.</p>}

            <Text label="Bundle variant ID" value={form.parentVariantId} onChange={changeParent} />
            <Text
              label="Component variant IDs (comma separated)"
              value={form.components}
              onChange={changeLines}
            />
          </PopoverContent>
        </Popover>
      </div>
    </>
  );
}
function OfferBuilder({
  profile,
  disabled,
  onCommit,
  mode,
}: BuilderProps & { mode: OfferForm["mode"] }) {
  const [form, set, reset] = useForm({ ...offerDefaults, mode });
  const keys = offerBlockKeys(profile);
  const blockKey = keys.includes(form.blockKey) ? form.blockKey : (keys[0] ?? "");
  const built = profile && buildOffer(profile, { ...form, blockKey });
  return (
    <fieldset className="guided-offer">
      <legend>{mode === "breaks" ? "Quantity breaks" : "Bundle"}</legend>
      <div className="row">
        {keys.length ? (
          <Choice
            label="Offer block"
            value={blockKey}
            options={keys.map((key) => [key, blockName(profile, key)] as const)}
            onChange={set("blockKey")}
          />
        ) : (
          <p className="muted">Add an upsell, cross-sell or add-on block to attach offers.</p>
        )}
      </div>
      {form.mode === "breaks" ? (
        <div className="row">
          <Text
            label="Tiers"
            placeholder="2 items: 10% off, 4 items: 15% off"
            value={form.tiers}
            onChange={set("tiers")}
          />
        </div>
      ) : (
        <div className="row">
          <BundleProducts
            form={form}
            variants={bundleVariants(profile)}
            changeParent={set("parentVariantId")}
            changeLines={set("components")}
            changeTitle={set("title")}
          />
          <Text
            label="Bundle discount (%)"
            type="number"
            value={form.discountPercent}
            onChange={set("discountPercent")}
          />
        </div>
      )}
      <Submit
        built={built}
        disabled={disabled}
        label={form.mode === "breaks" ? "Set quantity breaks" : "Save bundle"}
        onCommit={(next) => {
          reset(form);
          onCommit(next, `Offer on block ${blockKey} saved`);
        }}
      />
    </fieldset>
  );
}

function OfferBuilders(props: BuilderProps) {
  return (
    <div className="guided-offers">
      <OfferBuilder {...props} mode="breaks" />
      <OfferBuilder {...props} mode="bundle" />
    </div>
  );
}

function ExperimentBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const editor = useEntryForm(profile, "experiments", experimentDefaults, experimentFormFromEntry);
  const { form, set, mode, entry } = editor;
  const saved = entry && experimentFormFromEntry(entry);
  const { keys: blockKeys, selected: effectiveBlockKey } = blockChoices(profile ?? {}, form, entry);
  const built = editor.guard((current) =>
    buildExperiment(current, { ...form, blockKey: effectiveBlockKey }),
  );
  const customArms = entry !== undefined && !standardArms(entry);
  const weight = Number(form.treatmentWeight);
  const holdout = Number.isInteger(weight) && weight >= 1 && weight <= 99 ? 100 - weight : null;
  return (
    <>
      <ModePicker
        mode={mode}
        keys={editor.keys}
        selected={form.key}
        entryLabel="Existing experiment"
        onMode={editor.chooseMode}
        onSelect={editor.edit}
      />
      <div className="row">
        {mode === "create" && (
          <Text label="Experiment key" value={form.key} onChange={set("key")} />
        )}
        <Text label="Name" value={form.name} onChange={set("name")} />
        <Choice
          label="Location"
          value={form.surface}
          options={surfaces}
          onChange={set("surface")}
        />
        <Text label="Slot" value={form.slot} onChange={set("slot")} />
        {form.surface === "checkout" && !customArms && (
          <Choice
            label="Target checkout block"
            value={effectiveBlockKey}
            options={[
              ["", "None (draft only)"],
              ...blockKeys.map((k) => [k, blockName(profile, k)] as const),
            ]}
            onChange={set("blockKey")}
          />
        )}
        <Choice
          label="Status"
          value={form.status}
          options={experimentStatuses.filter(
            ([status]) => status === "draft" || status === "running" || status === saved?.status,
          )}
          onChange={set("status")}
        />
        {!customArms && (
          <Text
            label="Variant weight (%)"
            type="number"
            value={form.treatmentWeight}
            onChange={set("treatmentWeight")}
          />
        )}
      </div>
      <p className="muted">
        {customArms
          ? "This experiment has custom variants. Edit variants and weights in Source JSON."
          : `Comparison group weight ${holdout === null ? "not set" : `${holdout}%`}. Weights add up to 100%.`}
      </p>
      <Submit
        built={built}
        disabled={disabled}
        label={mode === "edit" ? "Update experiment" : "Add experiment"}
        onCommit={(next) => {
          editor.saved(next);
          onCommit(next, `Experiment ${form.key} saved`);
        }}
      />
    </>
  );
}

const builders = [
  ["promo", "Promos", PromoBuilder],
  ["survey", "Surveys", SurveyBuilder],
  ["offer", "Quantity breaks and bundles", OfferBuilders],
  ["experiment", "Experiments", ExperimentBuilder],
] as const;

export function GuidedBuilders({
  profileText,
  locked,
  onUpdateProfile,
}: {
  profileText: string;
  locked: boolean;
  onUpdateProfile: (text: string) => void;
}) {
  const [active, setActive] = useState<(typeof builders)[number][0]>("promo");
  const [notice, setNotice] = useState("");
  const profile = readDraft(profileText);
  const commit = (next: Json, summary: string) => {
    onUpdateProfile(JSON.stringify(next, null, 2));
    setNotice(`${summary}. Review the change plan before publishing.`);
  };
  return (
    <section className="collection">
      <Tabs
        value={active}
        activationMode="manual"
        onValueChange={(value) => {
          const selected = builders.find(([key]) => key === value);
          if (selected && selected[0] !== active && maySwitchTabs()) setActive(selected[0]);
        }}
      >
        <TabsList variant="page" aria-label="Guided builders">
          {builders.map(([key, label]) => (
            <TabsTrigger key={key} value={key}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {!profile && (
          <p className="warning" role="alert">
            {MALFORMED_MESSAGE}
          </p>
        )}
        {builders.map(([key, , Builder]) => (
          <TabsContent key={key} value={key} forceMount hidden={active !== key}>
            <Builder profile={profile} disabled={locked || !profile} onCommit={commit} />
          </TabsContent>
        ))}
      </Tabs>
      <div aria-live="polite">{notice && <p>{notice}</p>}</div>
    </section>
  );
}
