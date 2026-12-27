// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Choice, Toggle } from "../src/app/config/form-fields";
import { workspaceHref } from "../src/app/app-search";
import { blockTitle } from "../src/app/blocks/describe";
import { sample } from "../src/sample";
import { ConfigActivity } from "../src/app/config/activity";
import { SampleSizeCalculator } from "../src/app/sample-size-calculator";
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));
const el = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(el);
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});
it("preserves Shopify launch parameters and record query during search", () => {
  expect(
    workspaceHref(
      "/blocks?edit=two%20words",
      true,
      "?host=YWI%3D&shop=store.myshopify.com&edit=old",
    ),
  ).toBe("/blocks?edit=two+words&embedded=1&host=YWI%3D&shop=store.myshopify.com");
});
it("distinguishes identical blocks by placement and then key", () => {
  const a = sample.blocks[0]!,
    b = { ...a, key: "second" },
    c = { ...a, key: "third", slot: "other" };
  expect(blockTitle(a, [a, b, c])).toBe("Complete the set · Checkout, after items · pair");
  expect(blockTitle(b, [a, b, c])).toContain(" · second");
  expect(blockTitle(c, [a, b, c])).toBe("Complete the set · Checkout, other");
});
it("renders the planner's default change and confidence corresponding to 5% significance", async () => {
  await act(async () => root.render(<SampleSizeCalculator />));
  expect(el.textContent).toContain("Tests a move from 4.0% to 4.6%");
  expect(el.querySelector('[aria-label="Confidence"]')?.textContent).toContain("95%");
});
it("reads each version and digest in its own activity panel", async () => {
  const entries = [8, 6, 5, 4].map((fromVersion, i) => ({
    fromVersion,
    toVersion: fromVersion + 1,
    profileDigest: String(i).repeat(64),
    actor: "operator",
    auditId: "audit-" + i,
    appliedAt: "2026-01-01T00:00:00Z",
    summary: { kind: "config_apply" as const, added: 1, updated: 0, removed: 0 },
  }));
  await act(async () => root.render(<ConfigActivity audit={{ source: "live", entries }} />));
  for (const [i, row] of entries.entries()) {
    await act(async () => el.querySelectorAll("tbody tr")[i]!.querySelector("button")!.click());
    const details = document.querySelector("details")!;
    expect(details.querySelector("summary")!.textContent).toBe("For developers");
    const identifiers = [...details.querySelectorAll("input")];
    expect(identifiers.map((input) => input.value)).toEqual([
      row.auditId,
      row.profileDigest.slice(0, 8) + "…" + row.profileDigest.slice(-4),
      row.actor,
      new Date(row.appliedAt).toISOString(),
    ]);
    await act(async () => identifiers[1]!.focus());
    expect(identifiers[1]!.value).toBe(row.profileDigest);
    expect(identifiers.every((input) => input.readOnly)).toBe(true);
    expect(details.parentElement!.textContent).toContain(
      `Version${row.fromVersion} to ${row.toVersion}`,
    );
    await act(async () =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Close")!.click(),
    );
  }
});
it("reads and writes both switch states and ignores disabled input", async () => {
  const change = vi.fn();
  for (const checked of [false, true]) {
    for (const disabled of [false, true]) {
      change.mockClear();
      await act(async () =>
        root.render(
          <Toggle label="Show" checked={checked} disabled={disabled} onChange={change} />,
        ),
      );
      const control = el.querySelector<HTMLButtonElement>("[role=switch]")!;
      expect(control.getAttribute("aria-checked")).toBe(String(checked));
      await act(async () => control.click());
      if (disabled) expect(change).not.toHaveBeenCalled();
      else expect(change).toHaveBeenCalledWith(!checked);
    }
  }
});
it("round trips empty and prefixed choices and prevents disabled changes", async () => {
  const change = vi.fn();
  for (const value of ["", "v1"]) {
    for (const disabled of [false, true]) {
      change.mockClear();
      await act(async () =>
        root.render(
          <Choice
            label="Item"
            value={value}
            options={[
              ["", "None"],
              ["v1", "One"],
            ]}
            disabled={disabled}
            onChange={change}
          />,
        ),
      );
      const control = el.querySelector<HTMLButtonElement>("[role=combobox]")!;
      expect(control.textContent).toContain(value ? "One" : "None");
      await act(async () => control.click());
      if (disabled) {
        expect(document.querySelector("[role=option]")).toBeNull();
        expect(change).not.toHaveBeenCalled();
        continue;
      }
      const option = [...document.querySelectorAll<HTMLElement>("[role=option]")].find(
        (o) => o.textContent === (value ? "None" : "One"),
      )!;
      await act(async () => option.click());
      expect(change).toHaveBeenCalledWith(value ? "" : "v1");
    }
  }
});
