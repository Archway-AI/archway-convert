import { expect, it } from "vitest";
import * as engine from "../src/index.ts";

it("exports the quiz engine, binding diagnostics and net-margin lift from the package root", () => {
  for (const name of [
    "GuidedQuizSchema",
    "hasQuizCycle",
    "evaluateQuizSession",
    "diagnoseProfileBindings",
    "diagnoseAttributeBindings",
    "computeNetMarginLift",
  ] as const) {
    expect(engine[name], name).toBeDefined();
  }
});
