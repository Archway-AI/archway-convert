"use client";
import { Button } from "@archwayai/ui/ui";
import { useState } from "react";
import { blockTitle, readBlock } from "../blocks/describe";
import {
  blockChoices,
  buildExperimentEntry,
  buildExperimentPreview,
  defaultExperimentSlot,
  duplicateExperiment,
  editableStatuses,
  experimentAdvancedSettings,
  experimentDefaults,
  experimentFormFromEntry,
  standardArms,
  surfaces,
  type ExperimentForm,
} from "../config/experiment-builder";
import { Choice, Text } from "../config/form-fields";
import { str, uniqueKey, type Json } from "../config/promo-builder";
import {
  applyStagedDraft,
  createEdit,
  experimentsOf,
  findBlock,
  releaseBlockBinding,
  stagedDomainEdit,
  stageDomainEdit,
} from "../draft-store";
import { EntryEditor, type EntryKind, type FieldsProps, type Workspace } from "../entry-editor";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import { experimentEditHref } from "./describe";
import { ExperimentPreview } from "./experiment-preview";

/** Drafts a copy and returns where to edit it. Takes a staged entry exactly as it was drafted. */
export function stageDuplicate({ baseline, draft, update }: Workspace, entry: Json): string {
  const taken = experimentsOf(applyStagedDraft(baseline.profile, draft));
  const copy = duplicateExperiment(
    entry,
    taken.map(({ key }) => str(key)),
  );
  update((current) => stageDomainEdit(current, "experiments", baseline, createEdit(copy, null)));
  return experimentEditHref(str(copy["key"]));
}

/** The form with only a block it can still use, so moving an experiment lets go of its block. */
const settled = (profile: Json, form: ExperimentForm, existing: Json | undefined) => ({
  ...form,
  blockKey: blockChoices(profile, form, existing).selected,
});

const experimentKind: EntryKind<ExperimentForm> = {
  domain: "experiments",
  noun: "experiment",
  listLabel: "Overview",
  listHref: "/",
  backLabel: "Back to Overview",
  editHref: experimentEditHref,
  entriesOf: experimentsOf,
  build: (existing, form, base, profile) =>
    buildExperimentEntry(profile, existing, settled(profile, form, existing), base),
  buildPreview: (existing, form, base, profile) =>
    buildExperimentPreview(profile, existing, settled(profile, form, existing), base),
  release: (draft, existing, form, profile) => {
    const before = str(standardArms(existing)?.treatment["blockKey"]);
    return before && before !== settled(profile, form, existing).blockKey
      ? releaseBlockBinding(draft, before, form.key)
      : draft;
  },
  fromEntry: experimentFormFromEntry,
  advanced: experimentAdvancedSettings,
  blank: (entries) => ({
    ...experimentDefaults,
    key: uniqueKey(
      experimentDefaults.key,
      entries.map((entry) => str(entry["key"])),
    ),
    minExposuresPerArm: "",
    minConversionsPerArm: "",
    minWinProbabilityPct: "",
  }),
};

type Fields = FieldsProps<ExperimentForm>;

function TrafficFields({ form, set, current }: Fields) {
  if (current && !standardArms(current))
    return (
      <p className="muted">
        This experiment has custom variants. Edit variants and weights in Source JSON.
      </p>
    );
  const weight = Number(form.treatmentWeight);
  const valid = Number.isInteger(weight) && weight >= 1 && weight <= 99;
  const setWeight = set("treatmentWeight");
  return (
    <div className="row">
      <Text
        label="Variant traffic (%)"
        type="number"
        value={form.treatmentWeight}
        onChange={setWeight}
      />
      <input
        type="range"
        aria-label="Variant traffic slider"
        min={1}
        max={99}
        value={valid ? weight : 50}
        onChange={(event) => setWeight(event.target.value)}
      />
      {valid && (
        <p className="muted">
          Control holdout: {100 - weight}%, Variant: {weight}%
        </p>
      )}
    </div>
  );
}

function BlockField({ form, set, current, profile }: Fields) {
  if (form.surface !== "checkout" || (current && !standardArms(current))) return null;
  const { keys, selected } = blockChoices(profile, form, current);
  const label = (key: string) => {
    const block = readBlock(findBlock(profile, key));
    return block ? `${blockTitle(block)} (${key})` : `${key} (not found)`;
  };
  return (
    <div className="row">
      <Choice
        label="Checkout upsell block"
        value={selected}
        options={[["", "None"], ...keys.map((key) => [key, label(key)] as const)]}
        onChange={set("blockKey")}
      />
      <p className="muted">
        {keys.length
          ? "Binding a block assigns this experiment to that block when you save."
          : "No enabled upsell block uses this slot yet. Add one on Blocks before you run this test."}
      </p>
    </div>
  );
}

function ExperimentFields(props: Fields) {
  const { form, set, change, creating } = props;
  return (
    <>
      <div className="row">
        <Text label="Name" value={form.name} onChange={set("name")} />
        {creating && <Text label="Experiment key" value={form.key} onChange={set("key")} />}
        <Choice
          label="Status"
          value={form.status}
          options={editableStatuses}
          onChange={set("status")}
        />
        <Choice
          label="Location"
          value={form.surface}
          options={surfaces}
          onChange={(surface) =>
            change({
              surface,
              // A slot someone chose stays. The usual one follows the location.
              ...(form.slot === defaultExperimentSlot(form.surface)
                ? { slot: defaultExperimentSlot(surface) }
                : {}),
            })
          }
        />
        <Text label="Placement slot" value={form.slot} onChange={set("slot")} />
      </div>
      <TrafficFields {...props} />
      <BlockField {...props} />
      <fieldset className="option-rows">
        <legend>Promotion checks (optional)</legend>
        <p className="muted">
          What a variant has to reach before it can be promoted. Leave blank to use store defaults.
        </p>
        <div className="row">
          <Text
            label="Minimum visitors per arm"
            type="number"
            value={form.minExposuresPerArm ?? ""}
            onChange={set("minExposuresPerArm")}
          />
          <Text
            label="Minimum orders per arm"
            type="number"
            value={form.minConversionsPerArm ?? ""}
            onChange={set("minConversionsPerArm")}
          />
          <Text
            label="Minimum chance to beat control (%)"
            type="number"
            value={form.minWinProbabilityPct ?? ""}
            onChange={set("minWinProbabilityPct")}
          />
        </div>
      </fieldset>
    </>
  );
}

function ConcludedPanel({ entry, workspace }: { entry: Json; workspace: Workspace }) {
  const [target, setTarget] = useState<string | null>(null);
  const key = str(entry["key"]);
  const staged = stagedDomainEdit(workspace.draft, "experiments", key);
  return (
    <section className="panel" aria-label="Concluded experiment">
      {target && <Navigate href={target} />}
      <h2>{str(entry["name"])}</h2>
      <p>This experiment has concluded. Duplicate it from Overview to start a new test.</p>
      <div className="actions">
        <Button
          variant="primary"
          aria-label={`Duplicate ${key}`}
          onClick={() => setTarget(stageDuplicate(workspace, staged?.entry ?? entry))}
        >
          Duplicate
        </Button>
        <WorkspaceLink className="btn-secondary" href="/">
          Back to Overview
        </WorkspaceLink>
      </div>
    </section>
  );
}

/** The focused editor for one experiment. A missing `editKey` starts a new one. */
export function ExperimentEditor(props: {
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  return (
    <EntryEditor
      {...props}
      kind={experimentKind}
      renderFields={(fields) => <ExperimentFields {...fields} />}
      renderPreview={(entry, _form, profile) => (
        <ExperimentPreview entry={entry} profile={profile} />
      )}
      renderLocked={(entry) =>
        entry["status"] === "concluded" && (
          <ConcludedPanel entry={entry} workspace={props.workspace} />
        )
      }
    />
  );
}
