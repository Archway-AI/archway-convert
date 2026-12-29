"use client";
import { PageHeader } from "../../page-header";
import { Card, Button } from "@archwayai/ui/ui";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { profileBlockTitle, readBlock, shortTitle } from "../blocks/describe";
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
import { PlacementSlot, Choice, Text } from "../config/form-fields";
import { str, uniqueKey, type Json } from "../config/promo-builder";
import {
  blocksOf,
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
import { experimentEditHref, readExperiment, trafficLabel } from "./describe";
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

const experimentKind = (plannedVisitors = ""): EntryKind<ExperimentForm> => ({
  domain: "experiments",
  noun: "experiment",
  listLabel: "Experiments",
  listHref: "/experiments",
  backLabel: "Back to experiments",
  editHref: experimentEditHref,
  entriesOf: experimentsOf,
  build: (existing, form, base, profile) =>
    buildExperimentEntry(profile, existing, settled(profile, form, existing), base),
  buildPreview: (existing, form, base, profile) =>
    buildExperimentPreview(profile, existing, settled(profile, form, existing), base),
  release: (draft, existing, form, profile) =>
    releaseBlockBinding(draft, profile, form.key, settled(profile, form, existing).blockKey),
  fromEntry: experimentFormFromEntry,
  advanced: experimentAdvancedSettings,
  blank: (entries) => ({
    ...experimentDefaults,
    key: uniqueKey(
      experimentDefaults.key,
      entries.map((entry) => str(entry["key"])),
    ),
    minExposuresPerArm: plannedVisitors,
    minConversionsPerArm: "",
    minWinProbabilityPct: "",
  }),
});

type Fields = FieldsProps<ExperimentForm>;

function TrafficFields({ form, set, current, profile }: Fields) {
  const [last, setLast] = useState(50);
  if (current && !standardArms(current)) {
    const variants = readExperiment(current)?.variants ?? [];
    return (
      <div className="traffic-fields">
        <div className="split-legend">
          {variants.map((v) => (
            <div className="between" key={v.variantKey}>
              <span>{trafficLabel(variants, v.variantKey)}</span>
              <span>{v.weight}%</span>
            </div>
          ))}
        </div>
        <p className="muted">Change these weights in For developers.</p>
        <WorkspaceLink className="btn-secondary" href="/config?view=source">
          For developers
        </WorkspaceLink>
      </div>
    );
  }
  const weight = Number(form.treatmentWeight);
  const valid = Number.isInteger(weight) && weight >= 1 && weight <= 99;
  if (valid && last !== weight) setLast(weight);
  const selected = blockChoices(profile, form, current).selected;

  const setWeight = set("treatmentWeight");
  const holdoutKey = str(standardArms(current)?.holdout["blockKey"]);
  const noOffer =
    !holdoutKey || readBlock(findBlock(profile, holdoutKey))?.blockType === "control_holdout";
  const treatmentKey = str(standardArms(current)?.treatment["blockKey"]);
  const treatment = readBlock(
    findBlock(profile, form.surface === "checkout" ? (selected ?? "") : treatmentKey),
  );
  return (
    <div className="traffic-fields">
      <Text
        label="Version B traffic (%)"
        type="number"
        error={!valid ? "Enter a whole number from 1 to 99." : undefined}
        value={form.treatmentWeight}
        onChange={setWeight}
      />
      {valid && <p className="muted">Enter a whole number from 1 to 99.</p>}
      <div className="between muted">
        <span>Comparison group{noOffer ? ", no offer" : ""}</span>
        <span>{100 - last}%</span>
      </div>
      <input
        style={{
          background: `linear-gradient(to right, var(--ds-chart-teal) ${100 - last}%,var(--ds-subtle) 0)`,
        }}
        type="range"
        aria-label="Version B traffic slider"
        min={1}
        max={99}
        value={last}
        onChange={(event) => setWeight(event.target.value)}
      />
      <div className="between muted">
        <span>Version B{treatment ? ", " + shortTitle(treatment) : ""}</span>
        <span>{last}%</span>
      </div>
    </div>
  );
}

function BlockField({ form, set, current, profile }: Fields) {
  if (current && !standardArms(current)) return null;
  if (form.surface !== "checkout" && form.status === "concluded") {
    const key = str(standardArms(current)?.treatment["blockKey"]);
    const block = key && readBlock(findBlock(profile, key));
    return block ? (
      <Choice
        label="Offer block for version B"
        disabled
        value={key}
        options={[[key, shortTitle(block)]]}
        onChange={set("blockKey")}
      />
    ) : null;
  }
  const { keys, selected } = blockChoices(profile, form, current);
  const label = (key: string) => {
    const block = readBlock(findBlock(profile, key));
    if (!block) return `${key} (not found)`;
    const name = shortTitle(block);
    const ambiguous = keys.some((other) => {
      const peer = other !== key && readBlock(findBlock(profile, other));
      return peer && shortTitle(peer) === name;
    });
    return ambiguous ? profileBlockTitle(block, profile) : name;
  };
  if (form.surface !== "checkout")
    return selected ? (
      <Choice
        label="Offer block for version B"
        value={selected}
        disabled
        options={[[selected, label(selected)]]}
        onChange={set("blockKey")}
      />
    ) : null;
  return (
    <>
      <Choice
        label="Offer block for version B"
        value={selected}
        options={[["", "None"], ...keys.map((key) => [key, label(key)] as const)]}
        onChange={set("blockKey")}
      />
      <p className="muted">
        {keys.length
          ? "Saving assigns this experiment to the block."
          : "No enabled upsell block uses this slot yet. Add one on Blocks before you run this test."}
      </p>
    </>
  );
}

function ExperimentFields(props: Fields) {
  const { form, set, change } = props;
  return (
    <>
      <Card className="edit-card">
        <h2 className="card-heading">Experiment</h2>
        <Text
          label="Name"
          value={form.name}
          onChange={set("name")}
          error={props.problem === "Enter a name." ? props.problem : undefined}
        />

        <div className="experiment-placement">
          <Choice
            label="Location"
            value={form.surface}
            options={surfaces}
            onChange={(surface) =>
              change({
                surface,
                ...(form.slot === defaultExperimentSlot(form.surface)
                  ? { slot: defaultExperimentSlot(surface) }
                  : {}),
              })
            }
          />
          <PlacementSlot
            allowCustom
            slots={[
              defaultExperimentSlot(form.surface),
              ...[...blocksOf(props.profile), ...experimentsOf(props.profile)]
                .filter((e) => e["surface"] === form.surface)
                .map((e) => str(e["slot"]))
                .filter(Boolean),
            ]}
            value={form.slot}
            onChange={set("slot")}
          />
        </div>
        <Choice
          label="Status"
          value={form.status}
          options={form.status === "concluded" ? [["concluded", "Finished"]] : editableStatuses}
          onChange={set("status")}
        />
        {form.status !== "running" && form.status !== "concluded" && (
          <p className="assignment-hint">Shoppers are not assigned until you set it to Running.</p>
        )}
      </Card>
      <Card className="edit-card">
        <h2 className="card-heading">Who sees what</h2>
        <TrafficFields {...props} />
        <BlockField {...props} />
      </Card>
      <Card className="edit-card">
        <header className="card-heading checks-heading">
          <h2>Promotion checks</h2>
          <p className="muted">
            What a version has to reach before you can promote it. Leave blank to use the built-in
            checks.
          </p>
        </header>
        <div className="promotion-checks">
          <Text
            label="Minimum visitors per version"
            type="number"
            value={form.minExposuresPerArm ?? ""}
            onChange={set("minExposuresPerArm")}
          />
          <Text
            label="Minimum orders per version"
            type="number"
            value={form.minConversionsPerArm ?? ""}
            onChange={set("minConversionsPerArm")}
          />
          <Text
            label="Chance to beat comparison (%)"
            type="number"
            value={form.minWinProbabilityPct ?? ""}
            onChange={set("minWinProbabilityPct")}
          />
        </div>
      </Card>
    </>
  );
}

function ConcludedPanel({
  entry,
  workspace,
  sample,
  shopDomain,
}: {
  entry: Json;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  const [target, setTarget] = useState<string | null>(null);
  const key = str(entry["key"]);
  const staged = stagedDomainEdit(workspace.draft, "experiments", key);
  const profile = workspace.baseline.profile;
  return (
    <>
      <PageHeader
        title={str(entry["name"]) || key}
        back={{ label: "Experiments", href: "/experiments" }}
        sample={sample}
        shopDomain={shopDomain}
      >
        <Button variant="secondary" disabled>
          Discard
        </Button>
        <Button disabled>Save draft</Button>
        <Button variant="secondary" disabled>
          Review changes
        </Button>
        <Button
          variant="primary"
          aria-label={`Duplicate ${key}`}
          onClick={() => setTarget(stageDuplicate(workspace, staged?.entry ?? entry))}
        >
          Duplicate
        </Button>
      </PageHeader>
      <section className="collection" aria-label="Concluded experiment">
        {target && <Navigate href={target} />}
        <div className="panel publish-notice row finished-experiment">
          <TriangleAlert size={16} aria-hidden="true" /> This experiment finished. Duplicate it to
          make changes.
          <WorkspaceLink className="btn-secondary" href="/experiments">
            Back to Experiments
          </WorkspaceLink>
        </div>
        <div className="promo-editor focused-form editor-cards">
          <fieldset disabled className="locked-editor-fields">
            <ExperimentFields
              form={experimentFormFromEntry(entry)}
              set={() => () => {}}
              change={() => {}}
              creating={false}
              current={entry}
              profile={profile}
            />
          </fieldset>
          <ExperimentPreview entry={entry} profile={profile} />
        </div>
      </section>
    </>
  );
}

/** The focused editor for one experiment. A missing `editKey` starts a new one. */
export function ExperimentEditor(props: {
  plannedVisitors?: string | undefined;
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  return (
    <EntryEditor
      {...props}
      kind={experimentKind(props.plannedVisitors)}

      renderFields={(fields) => <ExperimentFields {...fields} />}
      renderTechnical={({ form, set, creating, keyError }) => (
        <>
          {creating && (
            <Text label="Experiment ID" error={keyError} value={form.key} onChange={set("key")} />
          )}
        </>
      )}
      renderPreview={(entry, form, profile) => (
        <ExperimentPreview
          invalid={!/^[1-9]\d?$/.test(form.treatmentWeight)}
          entry={entry}
          profile={profile}
        />
      )}
      renderLocked={(entry) =>
        entry["status"] === "concluded" && (
          <ConcludedPanel
            entry={entry}
            workspace={props.workspace}
            sample={props.sample}
            shopDomain={props.shopDomain}
          />
        )
      }
    />
  );
}
