import { expect, it } from "vitest";
import { moveItem } from "../src/app/reorder";
it("moves an answer with its key, leaving the original and invalid drops alone", () => {
  const answers = [{ key: "first" }, { key: "second" }, { key: "third" }];
  expect(moveItem(answers, 0, 2)).toEqual([answers[1], answers[2], answers[0]]);
  expect(moveItem(answers, 2, 0)).toEqual([answers[2], answers[0], answers[1]]);
  expect(moveItem(answers, -1, 1)).toBe(answers);
  expect(moveItem(answers, 1, 4)).toBe(answers);
});
