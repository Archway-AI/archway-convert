import { describe } from "vitest";
import * as reference from "../src/evaluator.ts";
import { rulesCases } from "./evaluator-cases.ts";
describe("evaluator", () => rulesCases(reference));
