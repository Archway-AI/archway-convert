"use client";

import { inline, outline, buttonText, muted } from "./store-layout.js";
import { useId, useState } from "react";
import {
  submitOnsiteSurvey,
  type OnsiteSurveyAnswer,
  type OnsiteSurveyConfig,
  type OnsiteSurveyFollowUp,
  type OnsiteSurveyIncentive,
  type OnsiteSurveyOption,
  type OnsiteSurveyResult,
} from "../core/onsite-survey.js";

type Props = {
  config: OnsiteSurveyConfig;
  onSubmit?: ((answer: OnsiteSurveyAnswer, result: OnsiteSurveyResult) => void) | undefined;
  onDismiss?: ((key: string) => void) | undefined;
};

function Choices({
  name,
  options,
  multi,
  value,
  onChange,
}: {
  name: string;
  options: readonly OnsiteSurveyOption[];
  multi: boolean;
  value: readonly string[];
  onChange: (keys: string[]) => void;
}) {
  return (
    <div role={multi ? "group" : "radiogroup"} style={{ display: "grid", gap: "0.85em" }}>
      {options.map((o) => (
        <label style={inline} key={o.key}>
          <input
            style={{ width: "1.2em", height: "1.2em", margin: 0 }}
            type={multi ? "checkbox" : "radio"}
            name={name}
            value={o.key}
            checked={value.includes(o.key)}
            onChange={(e) =>
              onChange(
                multi
                  ? e.target.checked
                    ? [...value, o.key]
                    : value.filter((k) => k !== o.key)
                  : [o.key],
              )
            }
          />
          {o.label}
        </label>
      ))}
    </div>
  );
}

export function OnsiteMicroSurvey({ config, onSubmit, onDismiss }: Props) {
  const id = useId();
  const [answer, setAnswer] = useState<OnsiteSurveyAnswer>({});
  const [followUp, setFollowUp] = useState<OnsiteSurveyFollowUp>();
  const [incentive, setIncentive] = useState<OnsiteSurveyIncentive>();
  const [error, setError] = useState(false);
  const [done, setDone] = useState(false);
  const [open, setOpen] = useState(true);
  if (!open) return null;
  const patch = (a: OnsiteSurveyAnswer) => setAnswer((prev) => ({ ...prev, ...a }));
  const patchFollowUp = (f: NonNullable<OnsiteSurveyAnswer["followUp"]>) =>
    setAnswer((prev) => ({ ...prev, followUp: { ...prev.followUp, ...f } }));
  const close = () => {
    setOpen(false);
    onDismiss?.(config.key);
  };
  const submit = () => {
    const result = submitOnsiteSurvey(config, answer);
    setError(!result.ok);
    if (!result.ok) return;
    onSubmit?.(answer, result);
    setFollowUp(result.followUp);
    setIncentive(result.incentive);
    setDone(!result.followUp);
  };
  const multi = config.questionType === "multi_response";
  const fOptions = followUp?.options ?? [];
  const fText = !!followUp && (followUp.allowFreeText ?? fOptions.length === 0);
  const asking = !done && !followUp;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={id}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          close();
        }
      }}
    >
      <p id={id} style={{ fontSize: 14 }}>
        {followUp && !done ? followUp.prompt : config.prompt}
      </p>
      {asking && (config.questionType === "single_choice" || multi) && (
        <Choices
          name={id}
          options={config.options}
          multi={multi}
          value={answer.optionKeys ?? []}
          onChange={(optionKeys) => patch({ optionKeys })}
        />
      )}
      {asking && config.questionType === "nps" && (
        <div role="group" aria-label="Score from 0 to 10">
          {Array.from({ length: 11 }, (_, n) => (
            <button
              key={n}
              type="button"
              aria-pressed={answer.score === n}
              onClick={() => patch({ score: n })}
            >
              {n}
            </button>
          ))}
        </div>
      )}
      {asking && config.questionType === "open_ended" && (
        <textarea aria-labelledby={id} onChange={(e) => patch({ text: e.target.value })} />
      )}
      {asking && config.questionType === "date" && (
        <input type="date" aria-labelledby={id} onChange={(e) => patch({ date: e.target.value })} />
      )}
      {followUp && !done && (
        <>
          {fOptions.length > 0 && (
            <Choices
              name={`${id}-f`}
              options={fOptions}
              multi={false}
              value={answer.followUp?.optionKeys ?? []}
              onChange={(optionKeys) => patchFollowUp({ optionKeys })}
            />
          )}
          {fText && (
            <label>
              <span style={{ fontSize: 13 }}>Your answer</span>
              <textarea
                aria-labelledby={id}
                onChange={(e) => patchFollowUp({ text: e.target.value })}
              />
            </label>
          )}
        </>
      )}
      {done && (
        <p role="status" style={{ ...muted, fontSize: 13 }}>
          {incentive ? (
            <>
              {incentive.label} <code>{incentive.couponCode}</code>
            </>
          ) : (
            "Thank you for your feedback"
          )}
        </p>
      )}
      {error && (
        <p role="alert" style={{ fontSize: 13 }}>
          Check your answer and try again.
        </p>
      )}
      <div style={inline}>
        {!done && (
          <button
            style={{ ...buttonText, width: followUp ? "100%" : "auto" }}
            type="button"
            onClick={submit}
          >
            Submit
          </button>
        )}
        <button
          style={{ ...outline, width: done ? "100%" : "auto" }}
          type="button"
          aria-label="Close survey"
          onClick={close}
        >
          Close survey
        </button>
      </div>
    </div>
  );
}
