"use client";

import { Card } from "@archwayai/ui/ui";
import { PromoPlacementSchema } from "@archwayai/convert-config/schema";
import { WorkspaceLoading } from "../workspace-loading";
import { useUnsavedEdits } from "../leave";
import { Button, Disclosure } from "@archwayai/ui/ui";
import { TriangleAlert } from "lucide-react";
import { EditorExtrasTarget } from "../editor-extras";
import { useId, useState, type ReactNode } from "react";
import { entryOptions, experimentOptions } from "../entry-editor";
import { splitList } from "../config/promo-builder";
import { PageHeader } from "../../page-header";
import {
  Choice,
  CountdownFields,
  PromoExtras,
  PromoFields,
  PromoTriggerFields,
  Text,
  Toggle,
} from "../config/form-fields";
import {
  advancedSettings,
  buildPromoEntry,
  objects,
  promoDefaults,
  popupFields,
  promoFormFromEntry,
  promoCurrency,
  shippingTitle,
  str,
  uniqueKey,
  type Json,
  type PromoForm,
} from "../config/promo-builder";
import {
  createEdit,
  findPromo,
  promosOf,
  sameJson,
  stagedEdit,
  stagedEdits,
  stageEdit,
  type useWorkspaceDraft,
} from "../draft-store";
import { FocusModeSync, WorkspaceLink } from "../workspace";
import { PromoPreview } from "./promo-preview";
import { editHref, Navigate } from "./navigate";

type Workspace = ReturnType<typeof useWorkspaceDraft>;

/** What the form edits, fixed when editing starts so a refresh cannot swap it mid-edit. */
interface Source {
  /** The staged or saved promo the form was filled from. Undefined for a new promo. */
  readonly current: Json | undefined;
  /** The published promo the edit is compared with, or null when there is none. */
  readonly base: Json | null;
  readonly version: number;
  readonly digest: string;
}

interface Session {
  readonly source: Source;
  readonly initial: PromoForm;
  readonly form: PromoForm;
  /** The last placement the form could build, so the preview survives a half-typed value. */
  readonly preview: Json;
}

function sourceFor({ baseline, draft }: Workspace, key: string | undefined): Source | null {
  const { version, digest, profile } = baseline;
  if (key === undefined) return { current: undefined, base: null, version, digest };
  const staged = stagedEdit(draft, key);
  const live = findPromo(profile, key);
  if (staged) return { current: staged.entry, base: staged.baseEntry, version, digest };
  return live ? { current: live, base: live, version, digest } : null;
}

function startSession(source: Source, takenKeys: readonly string[], timeZone: string): Session {
  const values = source.current
    ? promoFormFromEntry(source.current, timeZone)
    : { ...promoDefaults, key: uniqueKey(promoDefaults.key, takenKeys) };
  const initial = { ...values, timeZone, popup: popupFields(source.current) };
  const built = buildPromoEntry(source.current, initial);
  return {
    source,
    initial,
    form: initial,
    preview: source.current ?? (built.ok ? built.entry : {}),
  };
}

function EditorForm({
  editKey,
  source,
  workspace,
  now,
  sample,
  shopDomain,
  list,
  timeZone = "UTC",
}: {
  timeZone?: string | undefined;
  editKey: string | undefined;
  source: Source;
  workspace: Workspace;
  now: number;
  sample: boolean;
  shopDomain?: string | undefined;
  list?: ReactNode;
}) {
  const { baseline, draft, update } = workspace;
  const takenKeys = [
    ...promosOf(baseline.profile).map((promo) => String(promo["key"])),
    ...stagedEdits(draft).map(({ key }) => key),
  ];
  const formId = useId();
  const [session, setSession] = useState(() => startSession(source, takenKeys, timeZone));
  const [extras, setExtras] = useState<HTMLDivElement | null>(null);
  const [showList, setShowList] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const { form, initial } = session;
  const creating = editKey === undefined;
  const dirty = !sameJson(form, initial);
  useUnsavedEdits(dirty && !target);

  // Follow a staged, published or refreshed promo, but never replace what someone is typing.
  if (
    !creating &&
    !dirty &&
    !(
      sameJson(source.current, session.source.current) && sameJson(source.base, session.source.base)
    )
  )
    setSession(startSession(source, takenKeys, timeZone));

  const built = buildPromoEntry(session.source.current, form);
  const problem =
    creating && !target && takenKeys.includes(form.key)
      ? `Key ${form.key} already exists. Choose another key.`
      : built.ok
        ? null
        : built.message;

  const set =
    <K extends keyof PromoForm>(field: K) =>
    (value: PromoForm[K]) =>
      setSession((current) => {
        const next: PromoForm = {
          ...current.form,
          [field]: value,
          ...((field === "leadCapture" || field === "email" || field === "sms") && !value
            ? { twoStepCapture: false }
            : {}),
        };
        const result = buildPromoEntry(current.source.current, next);
        return { ...current, form: next, preview: result.ok ? result.entry : current.preview };
      });

  function stage() {
    if (!built.ok || problem) return;
    const { base } = session.source;
    // An edit started on an older copy of this promo keeps that version, so publishing rechecks it.
    const { version, digest } = sameJson(base, source.base) ? source : session.source;
    const edit = createEdit(built.entry, base);
    update((current) => stageEdit(current, { version, digest }, edit));
    if (creating) setTarget(editHref(form.key));
    else setSession(startSession({ ...session.source, current: built.entry }, takenKeys, timeZone));
  }

  const promoTitle = creating
    ? "New promo"
    : (initial.kind === "promo_bar"
        ? typeof source.current?.["freeShippingThresholdCents"] === "number"
          ? shippingTitle(
              source.current["freeShippingThresholdCents"],
              promoCurrency(source.current),
            )
          : initial.message
        : initial.heading) || "Edit promo";
  const advanced = session.source.current ? advancedSettings(session.source.current) : [];
  const [trigger] = objects(session.source.current?.["triggers"]);
  const parsed = PromoPlacementSchema.safeParse(session.source.current);
  const placement = parsed.success ? parsed.data : null;
  const popup = form.popup ?? popupFields(session.source.current);
  const updatePopup =
    <K extends keyof typeof popup>(key: K) =>
    (value: (typeof popup)[K]) =>
      set("popup")({ ...popup, [key]: value });
  const experiment = objects(baseline.profile["experiments"]).find(
    ({ key }) => key === placement?.experimentKey,
  );
  const barLabel = form.freeShippingThreshold.trim()
    ? "Free shipping bar"
    : form.countdown !== "none"
      ? "Countdown bar"
      : "Message bar";
  const hiddenPaths = (
    <label>
      Hidden on
      {popup.hidden.includes("\n") &&
      popup.hidden.split("\n").some((path) => /,\s+\//.test(path)) ? (
        <textarea value={popup.hidden} onChange={(e) => updatePopup("hidden")(e.target.value)} />
      ) : (
        <input
          placeholder="/checkout, /account"
          value={popup.hidden.replaceAll("\n", ", ")}
          onChange={(e) => updatePopup("hidden")(e.target.value)}
        />
      )}
    </label>
  );
  return (
    <>
      <FocusModeSync active={!showList} />
      <PageHeader
        editorDirty={showList ? undefined : dirty}
        title={showList ? "Promos" : promoTitle}
        sample={sample}
        shopDomain={shopDomain}
        {...(!showList ? { back: { label: "Promos", href: "/promos" } } : {})}
      >
        {showList ? (
          creating ? (
            <Button variant="primary" onClick={() => setShowList(false)}>
              New promo
            </Button>
          ) : (
            <WorkspaceLink className="btn-primary" href="/promos?new=1">
              New promo
            </WorkspaceLink>
          )
        ) : (
          <>
            {creating ? (
              <WorkspaceLink className="btn-secondary" href="/promos">
                Cancel
              </WorkspaceLink>
            ) : (
              <Button
                variant="secondary"
                disabled={!dirty}
                onClick={() => setSession(startSession(session.source, takenKeys, timeZone))}
              >
                Discard
              </Button>
            )}
            <Button
              type="submit"
              form={formId}
              variant="primary"
              disabled={problem !== null || (!creating && !dirty)}
            >
              Save draft
            </Button>
          </>
        )}
      </PageHeader>
      {showList && (
        <nav className="promo-tabs" aria-label="Promo views">
          <Button aria-pressed={true} onClick={() => setShowList(true)}>
            Promos
          </Button>
          <Button aria-pressed={false} onClick={() => setShowList(false)}>
            {promoTitle}
          </Button>
        </nav>
      )}
      {showList && (
        <>
          {dirty && (
            <div className="panel publish-notice between" role="status">
              <span className="row">
                <TriangleAlert size={16} aria-hidden="true" />
                Unsaved edits are still open in {promoTitle}.
              </span>
              <Button variant="secondary" onClick={() => setShowList(false)}>
                Back to promo
              </Button>
            </div>
          )}
          {list}
        </>
      )}
      <div hidden={showList}>
        <div className="promo-editor focused-form promo-form">
          {target && <Navigate href={target} replace />}
          <section className="editor-cards" aria-label="Promo settings">
            <form
              id={formId}
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                stage();
              }}
            >
              <Card className="edit-card promo-message-card">
                <div className="between card-heading">
                  <h2>{form.kind === "promo_bar" ? "Message" : "Pop-up"}</h2>
                  <Toggle
                    label={(form.enabled ?? true) ? "On" : "Off"}
                    checked={form.enabled ?? true}
                    onChange={set("enabled")}
                  />
                </div>
                <Choice
                  label="Kind"
                  value={form.kind}
                  options={[
                    ["promo_bar", barLabel],
                    ["promo_overlay", form.leadCapture ? "Lead capture" : "Pop-up"],
                  ]}
                  onChange={set("kind")}
                  disabled={!creating}
                />
                <PromoFields
                  form={form}
                  set={set}
                  currency={promoCurrency(session.source.current)}
                />
                {form.kind === "promo_overlay" && (
                  <Text
                    label={
                      form.leadCapture
                        ? "Coupon code shown after sign-up"
                        : "Coupon code shown to visitors"
                    }
                    value={popup.coupon}
                    onChange={updatePopup("coupon")}
                  />
                )}
              </Card>
              {form.kind === "promo_bar" && form.countdown !== "none" && (
                <Card className="edit-card">
                  <h2 className="card-heading">Countdown</h2>
                  <CountdownFields form={form} set={set} />
                  {problem?.includes("duration") && (
                    <p role="alert" className="field-error">
                      Invalid changes keep the last valid preview.
                    </p>
                  )}
                </Card>
              )}
              {form.kind === "promo_overlay" && (
                <Card className="edit-card">
                  <h2 className="card-heading">When it opens</h2>
                  {popup.simple ? (
                    <>
                      <div className="exit-intent">
                        <Toggle
                          label="Exit intent"
                          checked={popup.exit}
                          onChange={updatePopup("exit")}
                        />
                        <p className="muted">When the visitor moves to leave the page</p>
                      </div>
                      <div className="row">
                        <Text
                          label="Scrolled (%)"
                          type="number"
                          value={popup.scroll}
                          onChange={updatePopup("scroll")}
                        />
                        <Text
                          label="Seconds on the page"
                          type="number"
                          value={popup.dwell}
                          onChange={updatePopup("dwell")}
                        />
                      </div>
                      <p className="muted">Leave a number blank to turn that trigger off.</p>
                    </>
                  ) : (
                    <PromoTriggerFields
                      form={form}
                      set={set}
                      cartTrigger={trigger?.["type"] === "cart_value"}
                    />
                  )}
                  <Text
                    label="Wait after it is closed"
                    placeholder="Hours or days"
                    value={popup.cooldown}
                    onChange={updatePopup("cooldown")}
                  />
                </Card>
              )}
              <Card className="edit-card">
                <h2 className="card-heading">Who sees it</h2>
                {form.kind === "promo_overlay" && hiddenPaths}
                <Disclosure
                  openOnError
                  className="country-picker"
                  summary={
                    <>
                      <span>Countries</span>
                      <span className="country-value">{countryNames(popup.countries)}</span>
                    </>
                  }
                >
                  <Text
                    label="Countries (two-letter codes)"
                    invalid={!!problem?.includes("two-letter")}
                    placeholder="All countries"
                    value={popup.countries}
                    onChange={updatePopup("countries")}
                  />
                  <div className="country-choices">
                    {countryOptions.map(([code, name]) => {
                      const chosen = splitList(popup.countries.toUpperCase());
                      return (
                        <label key={code}>
                          <input
                            type="checkbox"
                            checked={chosen.includes(code)}
                            onChange={(e) =>
                              updatePopup("countries")(
                                (e.target.checked
                                  ? [...chosen, code]
                                  : chosen.filter((c) => c !== code)
                                ).join(", "),
                              )
                            }
                          />
                          {name}
                        </label>
                      );
                    })}
                  </div>
                </Disclosure>
                {form.kind === "promo_bar" && hiddenPaths}
                {form.kind === "promo_bar" ? (
                  <Choice
                    label="Experiment (optional)"
                    value={form.experimentKey ?? ""}
                    onChange={set("experimentKey")}
                    options={entryOptions(
                      experimentOptions(objects(baseline.profile["experiments"])),
                      form.experimentKey ?? "",
                      "None",
                    )}
                  />
                ) : (
                  placement?.experimentKey && (
                    <p>
                      Experiment (optional):{" "}
                      {str(experiment?.["name"]) ||
                        (placement?.experimentKey ? "Experiment unavailable" : "None")}
                    </p>
                  )
                )}
              </Card>
              {problem &&
                problem !== "Enter a message." &&
                !(form.kind === "promo_bar" && problem.includes("duration")) && (
                  <p className="warning" role="alert">
                    {problem} Invalid changes keep the last valid preview.
                  </p>
                )}
              {list && dirty && (
                <Button type="button" variant="secondary" onClick={() => setShowList(true)}>
                  View promos
                </Button>
              )}
              <Disclosure
                summary="For developers"
                className="technical"
                open={creating || undefined}
                openOnError
              >
                {form.kind === "promo_bar" && form.countdown === "none" && (
                  <CountdownFields form={form} set={set} />
                )}
                <div ref={setExtras} className="editor-extras" />

                <PromoExtras form={form} set={set} />
                {creating && <Text label="Placement key" value={form.key} onChange={set("key")} />}
                {editKey && (
                  <p>
                    Placement key <code>{editKey}</code>
                  </p>
                )}
                {advanced.length > 0 && (
                  <p className="muted">
                    {form.kind === "promo_overlay"
                      ? "Saved settings"
                      : "Unchanged advanced settings"}
                    : {advanced.join(", ")}.
                  </p>
                )}
                <WorkspaceLink href="/config?view=source">Open in Source JSON</WorkspaceLink>
              </Disclosure>
            </form>
          </section>
          <EditorExtrasTarget.Provider value={extras}>
            <PromoPreview
              emptyMessage={creating && form.kind === "promo_bar" && !form.message.trim()}
              shopDomain={shopDomain}
              entry={session.preview}
              now={now}
            />
          </EditorExtrasTarget.Provider>
        </div>
      </div>
    </>
  );
}

/** The focused editor for one promo. A missing `editKey` starts a new one. */
export function PromoEditor({
  editKey,
  workspace,
  sample,
  shopDomain,
  now,
  list,
  timeZone = "UTC",
}: {
  timeZone?: string | undefined;
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
  now: number;
  list?: ReactNode;
}) {
  const source = sourceFor(workspace, editKey);
  const { ready } = workspace;
  if (ready && source)
    return (
      <EditorForm
        editKey={editKey}
        source={source}
        workspace={workspace}
        now={now}
        sample={sample}
        shopDomain={shopDomain}
        list={list}
        timeZone={timeZone}
      />
    );
  return (
    <>
      <PageHeader
        title={ready ? "Promos" : editKey === undefined ? "New promo" : "Edit promo"}
        sample={sample}
        shopDomain={shopDomain}
        back={{ label: "Promos", href: "/promos" }}
      />
      {!ready ? (
        <WorkspaceLoading title="Promos" />
      ) : (
        <div className="warning" role="status">
          <span>This promo may have been removed or renamed.</span>
          <WorkspaceLink href="/promos">View all promos</WorkspaceLink>
          <Disclosure className="technical" summary="For developers">
            Placement key: <code>{editKey}</code>
          </Disclosure>
        </div>
      )}
    </>
  );
}

const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
function countryNames(value: string) {
  return (
    splitList(value.toUpperCase())
      .map((code) => (/^[A-Z]{2}$/.test(code) ? (names.of(code) ?? code) : code))
      .join(", ") || "Everywhere"
  );
}
const countryOptions = Array.from({ length: 26 * 26 }, (_, i) =>
  String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)),
)
  .flatMap((code) => {
    const name = names.of(code);
    return name ? [[code, name] as const] : [];
  })
  .toSorted((a, b) => a[1].localeCompare(b[1], "en"));
