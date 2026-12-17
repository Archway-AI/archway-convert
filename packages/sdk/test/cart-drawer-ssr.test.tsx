import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CountdownTimer, SmartCartDrawer } from "../src/react/drawer.js";

it("renders a reservation with an explicit server clock before opening the modal", () => {
  const onClose = vi.fn();
  const html = renderToString(
    <SmartCartDrawer open onClose={onClose}>
      <CountdownTimer
        nowMs={100}
        config={{ mode: "reservation", startedAtMs: 0, durationMs: 60_100 }}
      />
    </SmartCartDrawer>,
  );
  expect(html).toContain('aria-label="Cart"');
  expect(html).toContain("01:00");
  expect(onClose).not.toHaveBeenCalled();
});
