"use client";
import type { ProfileSurvey } from "@archwayai/convert-config";
import { Badge, Button } from "@archwayai/ui/ui";
import { useId, useState } from "react";
import { Choice } from "../config/form-fields";
import type { Json } from "../config/promo-builder";
import { surveySlots } from "../config/survey-builder";
import { deliveredAnswers, deliveryProblems, readSurvey } from "./describe";

type Device = "desktop" | "mobile";
type ShopperState = "before" | "submitted";
const views = [
  ["desktop", "Desktop"],
  ["mobile", "Mobile"],
  ["compare", "Compare devices"],
] as const;
const deviceLabels = { desktop: "Desktop preview", mobile: "Mobile preview" } as const;
const scores = Array.from({ length: 11 }, (_, score) => score);

function ChoiceAnswers({ survey, multiple }: { survey: ProfileSurvey; multiple: boolean }) {
  const name = useId();
  const { namedOptions, otherLabel, maxSelections } = deliveredAnswers(survey);
  return (
    <>
      {multiple && (
        <p className="muted">
          {maxSelections ? `Choose up to ${maxSelections}.` : "Choose all that apply."}
        </p>
      )}
      {[
        ...namedOptions,
        ...(otherLabel === undefined ? [] : [{ key: "preview-other", label: otherLabel }]),
      ].map(({ key, label }) => (
        <label className="preview-answer" key={key}>
          <input type={multiple ? "checkbox" : "radio"} name={name} />
          {label}
        </label>
      ))}
    </>
  );
}

function ScoreAnswers() {
  const [chosen, setChosen] = useState<number | null>(null);
  return (
    <>
      <div className="preview-scores">
        {scores.map((score) => (
          <Button
            key={score}
            variant="secondary"
            aria-pressed={chosen === score}
            onClick={() => setChosen(score)}
          >
            {score}
          </Button>
        ))}
      </div>
      <p className="between muted">
        <span>0: not at all likely</span>
        <span>10: extremely likely</span>
      </p>
    </>
  );
}

function Answers({ survey }: { survey: ProfileSurvey }) {
  switch (survey.questionType) {
    case "nps":
      return <ScoreAnswers />;
    case "open_ended":
      return <textarea rows={4} aria-label="Your answer" />;
    case "date":
      return <input type="date" aria-label="Your answer" />;
    default:
      return <ChoiceAnswers survey={survey} multiple={survey.questionType === "multi_response"} />;
  }
}

/** The survey itself, as it appears inside a preview frame. */
export function SurveyCard({ survey, state }: { survey: ProfileSurvey; state: ShopperState }) {
  const { incentive } = survey;
  if (state === "submitted")
    return (
      <div className="preview-survey">
        <h3>Thanks for sharing!</h3>
        {incentive && (
          <p className="row">
            {incentive.label && <span>{incentive.label}</span>}
            <Badge tone="accent">{incentive.couponCode}</Badge>
          </p>
        )}
      </div>
    );
  return (
    <div className="preview-survey">
      <fieldset>
        <legend>{survey.prompt}</legend>
        <Answers key={survey.questionType} survey={survey} />
      </fieldset>
      <Button disabled>Submit response</Button>
    </div>
  );
}

/** One survey as shoppers meet it after checkout, drawn without the store's theme. */
export function SurveyPreview({ entry }: { entry: Json }) {
  const [view, setView] = useState<(typeof views)[number][0]>("desktop");
  const [state, setState] = useState<ShopperState>("before");
  const survey = readSurvey(entry);
  const devices: readonly Device[] = view === "compare" ? ["desktop", "mobile"] : [view];
  const { blockers, skippedLabels } = survey
    ? deliveryProblems(survey)
    : { blockers: [], skippedLabels: [] };
  const page = surveySlots.find(([slot]) => slot === survey?.slot)?.[1];
  return (
    <section className="promo-preview" aria-labelledby="preview-title">
      <div className="between">
        <div>
          <h2 id="preview-title">Checkout survey preview</h2>
          <p className="muted">Store theme fonts and colors may differ.</p>
        </div>
        <div className="row" role="group" aria-label="Preview device">
          {views.map(([value, label]) => (
            <Button
              key={value}
              variant="secondary"
              aria-pressed={view === value}
              onClick={() => setView(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      <div className="row preview-states">
        <Choice
          label="Shopper state"
          value={state}
          options={[
            ["before", "Before submitting"],
            ["submitted", "Submitted"],
          ]}
          onChange={setState}
        />
      </div>
      {survey?.enabled === false && (
        <p className="preview-suppressed">
          <Badge>Disabled</Badge>
          <span className="muted">Shoppers will not see this survey until you enable it.</span>
        </p>
      )}
      {blockers.length > 0 && (
        <p className="warning" role="status">
          Archway Commerce will not show this survey. {blockers.join(" ")}
        </p>
      )}
      {skippedLabels.length > 0 && (
        <p className="warning" role="status">
          Archway Commerce will skip {skippedLabels.join(", ")}. Option keys can have up to 64
          characters, and labels cannot contain links.
        </p>
      )}
      <div className="preview-canvas" data-view={view}>
        {devices.map((device) => (
          <div
            key={device}
            className="preview-frame"
            data-device={device}
            role="group"
            aria-label={deviceLabels[device]}
          >
            <div className="preview-nav">{page}</div>
            {survey ? (
              <SurveyCard survey={survey} state={state} />
            ) : (
              <p className="preview-suppressed muted">
                Fix the highlighted settings to see a preview.
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
