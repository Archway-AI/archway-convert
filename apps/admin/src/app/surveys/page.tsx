import { sample } from "../../sample";
import { SurveyPanels } from "./survey-panels";
import { Sep } from "../../sep";

/** Synthetic aggregated responses per option, then Other. */
const counts = [210, 135, 85, 45, 25];

export default function Surveys() {
  return (
    <>
      <h1>Surveys</h1>
      <p className="muted">
        Thank you
        <Sep />
        First-order attribution
      </p>
      {sample.surveys.map((s) => (
        <SurveyPanels key={s.key} survey={s} counts={counts} />
      ))}
    </>
  );
}
