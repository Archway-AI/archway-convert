import { vi } from "vitest";
import type { ComponentProps } from "react";
import type { Choice, Toggle } from "../src/app/config/form-fields";

// The form tests dispatch native change events. Keep those fixtures at the field boundary.
// Exercise the shared portaled menus and switches in the browser.
vi.mock("../src/app/config/form-fields", async (original) => ({
  ...(await original<typeof import("../src/app/config/form-fields")>()),
  Choice: ({ error, label, value, options, onChange }: ComponentProps<typeof Choice>) => (
    <label>
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
      {error && <small role="alert">{error}</small>}
    </label>
  ),
  Toggle: ({ label, checked, onChange }: ComponentProps<typeof Toggle>) => (
    <label>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  ),
}));
