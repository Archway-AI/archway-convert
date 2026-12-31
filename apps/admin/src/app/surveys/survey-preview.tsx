"use client";
import type { ProfileSurvey } from "@archwayai/convert-config";
import { Badge, Button, Checkbox, Input, RadioGroup } from "@archwayai/ui/ui";
import { useId, useState } from "react";
import { DevicePreview } from "../device-preview";
import { Choice } from "../config/form-fields";
import type { Json } from "../config/promo-builder";
import { surveySlots } from "../config/survey-builder";
import { deliveredAnswers, deliveryProblems, readSurvey } from "./describe";

type ShopperState = "before" | "submitted";
const scores = Array.from({ length: 11 }, (_, score) => score);

function ChoiceAnswers({ survey, multiple }: { survey: ProfileSurvey; multiple: boolean }) {
  const name = useId();
  const { namedOptions, otherLabel, maxSelections } = deliveredAnswers(survey);
  const options = [
    ...namedOptions,
    ...(otherLabel === undefined ? [] : [{ key: "preview-other", label: otherLabel }]),
  ];
  if (!multiple)
    return (
      <RadioGroup
        name={name}
        legend={<span className="sr-only">Choose one answer</span>}
        options={options.map(({ key, label }) => ({ value: key, label }))}
      />
    );
  return (
    <>
      <p className="muted">
        {maxSelections
          ? `Choose up to ${["", "one", "two", "three", "four", "five"][maxSelections] ?? maxSelections} ${maxSelections === 1 ? "answer" : "answers"}.`
          : "Choose all that apply."}
      </p>

      {options.map(({ key, label }) => (
        <label className="preview-answer" key={key}>
          <Checkbox name={name} />
          <span>{label}</span>
        </label>
      ))}
    </>
  );
}

function ScoreAnswers() {
  const [chosen, setChosen] = useState("0");
  return (
    <Choice
      label="Score from 0 to 10"
      value={chosen}
      options={scores.map((n) => [String(n), String(n)] as const)}
      onChange={setChosen}
    />
  );
}

function Answers({ survey }: { survey: ProfileSurvey }) {
  switch (survey.questionType) {
    case "nps":
      return <ScoreAnswers />;
    case "open_ended":
      return (
        <label>
          Your answer
          <textarea rows={2} />
        </label>
      );
    case "date":
      return (
        <label>
          Date
          <Input placeholder="Choose date" />
        </label>
      );
    default:
      return <ChoiceAnswers survey={survey} multiple={survey.questionType === "multi_response"} />;
  }
}

/** The survey itself, as it appears inside a preview frame. */
export function SurveyCard({ survey, state }: { survey: ProfileSurvey; state: ShopperState }) {
  const { incentive } = survey;
  const { skippedLabels } = deliveryProblems(survey);
  if (state === "submitted")
    return (
      <div className="preview-survey">
        <h3>After submitting</h3>
        <Badge tone="ok">Thank you</Badge>

        {incentive && (
          <p className="row">
            {incentive.label && <span>{incentive.label}</span>}
            <span className="sample-code">Sample code · {incentive.couponCode}</span>
          </p>
        )}
      </div>
    );
  return (
    <div className="preview-survey">
      <fieldset>
        <legend>{survey.prompt}</legend>
        {skippedLabels.length > 0 && (
          <p role="status">
            <Badge tone="warn">
              {skippedLabels.length} {skippedLabels.length === 1 ? "answer" : "answers"} will be
              skipped
            </Badge>{" "}
          </p>
        )}

        <Answers key={survey.questionType} survey={survey} />
      </fieldset>
      <Button disabled>Submit response</Button>
    </div>
  );
}

/** One survey as shoppers meet it after checkout, drawn without the store's theme. */
export function SurveyPreview({
  entry,
  editing = false,
  stale = false,
}: {
  entry: Json;
  editing?: boolean;
  stale?: boolean;
}) {
  const [state, setState] = useState<ShopperState>("before");
  const survey = readSurvey(entry);
  const { blockers, skippedLabels } = survey
    ? deliveryProblems(survey)
    : { blockers: [], skippedLabels: [] };
  const page = surveySlots.find(([slot]) => slot === survey?.slot)?.[1];
  return (
    <DevicePreview
      title="Preview"
      compareInHeader
      footnote="Store theme fonts and colors may differ. The preview sends no response."
      nav={page && <div className="sr-only">{page}</div>}
      notice={
        survey?.enabled === false
          ? {
              badge: "Off",
              text: "Shoppers will not see this survey until you enable it.",
            }
          : undefined
      }
      details={
        <>
          {stale && (
            <p className="muted" role="status">
              Showing the last valid choices.
            </p>
          )}
          {!editing && skippedLabels.length > 0 && (
            <span className="warning" role="status">
              Archway Commerce will skip {skippedLabels.join(", ")}. Option keys can have up to 64
              characters. Labels must be 100 characters or fewer with no links or markup.
            </span>
          )}
          {blockers.length > 0 && (
            <p className="warning" role="status">
              Archway Commerce will not show this survey. {blockers.join(" ")}
            </p>
          )}
        </>
      }
      beforeCanvas={
        <>
          <Choice
            label="Show the preview as"
            value={state}
            options={[
              ["before", "Before submitting"],
              ["submitted", "After submitting"],
            ]}
            onChange={setState}
          />
        </>
      }
    >
      {survey && (
        <>
          <SurveyCard survey={survey} state={state} />
        </>
      )}
    </DevicePreview>
  );
}
