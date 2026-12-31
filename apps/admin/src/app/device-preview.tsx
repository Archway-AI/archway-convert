"use client";
import { Card, FilterChips, Disclosure, Badge, Button } from "@archwayai/ui/ui";
import { EditorExtrasTarget } from "./editor-extras";
import { X } from "lucide-react";
import { createPortal } from "react-dom";
import { useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Device = "desktop" | "mobile";
const views = [
  { value: "desktop", label: "Computer" },
  { value: "mobile", label: "Phone" },
] as const;
const deviceLabels = { desktop: "Computer", mobile: "Phone" } as const;

function DeviceComparison({
  children,
  renderFrame,
  onClose,
}: {
  children?: ReactNode;
  renderFrame: (device: Device) => ReactNode;
  onClose: () => void;
}) {
  const [devices, setDevices] = useState<Record<Device, Device>>({
    desktop: "desktop",
    mobile: "mobile",
  });
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal?.();
    return () => dialog?.close?.();
  }, []);
  return (
    <dialog
      className="review-dialog device-comparison"
      ref={ref}
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="between card-heading">
        <h2 id={title}>Compare devices</h2>
        <Button variant="ghost" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          Close
        </Button>
      </div>
      {children}
      <div className="device-comparison-grid">
        {views.map(({ value, label }) => (
          <div key={value}>
            <p className="muted">{deviceLabels[value]}</p>
            <Card className="comparison-pane">
              <div className="between card-heading">
                <h3>Preview</h3>
                <FilterChips
                  label={label + " preview device"}
                  value={devices[value]}
                  options={views}
                  onValueChange={(device) =>
                    setDevices((current) => ({ ...current, [value]: device }))
                  }
                />
              </div>
              <div className="preview-canvas">{renderFrame(devices[value])}</div>
            </Card>
          </div>
        ))}
      </div>
    </dialog>
  );
}

export function DevicePreview({
  title,
  beforePreview,
  beforeCanvas,
  footnote = "Store theme fonts and colors may differ.",
  menuControls,
  statesTitle = "Show the preview as",
  comparisonControls,
  compareInHeader = false,
  states,
  notice,
  nav,
  children,
  renderDevice,
  details,
}: {
  title: string;
  beforePreview?: ReactNode;
  beforeCanvas?: ReactNode;
  footnote?: ReactNode;
  menuControls?: ReactNode;
  statesTitle?: string | undefined;
  comparisonControls?: ReactNode;
  compareInHeader?: boolean;
  states?: ReactNode;
  notice?: { readonly badge: string; readonly text: string } | undefined;
  nav?: ReactNode;
  children?: ReactNode;
  renderDevice?: (device: Device) => ReactNode;
  details?: ReactNode;
}) {
  const id = useId();
  const extras = useContext(EditorExtrasTarget);
  const compareButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const [view, setView] = useState<Device>("desktop");
  const [comparing, setComparing] = useState(false);
  const frame = (device: Device) =>
    renderDevice?.(device) ?? (
      <div
        className="preview-frame"
        data-device={device}
        role="group"
        aria-label={deviceLabels[device]}
      >
        {nav}
        {children ?? (
          <p className="preview-suppressed muted">Fix the highlighted settings to see a preview.</p>
        )}
      </div>
    );
  const actions = compareInHeader ? (
    <Button
      ref={compareButton}
      type="button"
      variant="secondary"
      onClick={() => setComparing(true)}
    >
      Compare devices
    </Button>
  ) : extras ? (
    createPortal(
      <div className="row">
        {menuControls}
        <Button
          ref={compareButton}
          type="button"
          variant="secondary"
          onClick={() => setComparing(true)}
        >
          Compare devices
        </Button>
      </div>,
      extras,
    )
  ) : (
    <Disclosure
      ref={menu}
      summary={<span aria-label="More devices">•••</span>}
      className="rule-menu"
    >
      <div>
        {menuControls}
        <Button
          variant="secondary"
          onClick={(event) => {
            const menuElement = event.currentTarget.closest("details");
            if (menuElement) menuElement.open = false;
            setComparing(true);
          }}
        >
          Compare devices
        </Button>
      </div>
    </Disclosure>
  );
  return (
    <section className="promo-preview preview-stack" aria-labelledby={id}>
      {beforePreview}
      <Card className="edit-card">
        <div className="between card-heading device-heading">
          <h2 id={id}>{title}</h2>
          <FilterChips
            label="Preview device"
            value={view}
            options={views}
            onValueChange={setView}
          />
          {actions}
        </div>
        {notice && (
          <p className="preview-suppressed">
            <Badge>{notice.badge}</Badge> <span className="muted">{notice.text}</span>
          </p>
        )}
        {details}
        {beforeCanvas}
        <div className="preview-canvas">{frame(view)}</div>
        {comparing && (
          <DeviceComparison
            renderFrame={frame}
            onClose={() => {
              setComparing(false);
              // Native dialog close restores a visible opener. Only the collapsed menu needs help.
              if (!compareButton.current)
                requestAnimationFrame(() => menu.current?.querySelector("summary")?.focus());
            }}
          >
            {comparisonControls}
          </DeviceComparison>
        )}
        {footnote && <p className="muted">{footnote}</p>}
      </Card>
      {states && (
        <Card className="edit-card preview-scenarios">
          {statesTitle && <h3 className="card-heading">{statesTitle}</h3>}
          {states}
        </Card>
      )}
    </section>
  );
}
