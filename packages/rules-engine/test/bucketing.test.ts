import { describe } from "vitest";
import * as reference from "../src/bucketing.ts";
import { bucketCases } from "./bucketing-cases.ts";
describe("bucketing", () => bucketCases(reference));
