import { sample } from "../../sample";
import Sandbox from "./sandbox";

export default function Rulesets() {
  return (
    <>
      <h1>Rulesets</h1>
      <p className="muted">Rules run in priority order. The first eligible offer wins.</p>
      <Sandbox rulesets={sample.rulesets} />
    </>
  );
}
