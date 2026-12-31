"use client";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@archwayai/ui/ui";
import { useEffect, useRef, useState } from "react";
import { leaveRequestEvent, type LeaveRequest } from "./leave";

export function LeaveDialog() {
  const [request, setRequest] = useState<LeaveRequest>();
  const focus = useRef<Element | null>(null);

  useEffect(() => {
    const listen = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const next: LeaveRequest = event.detail;
      event.preventDefault();
      focus.current = next.focus;
      setRequest((active) => active ?? next);
    };
    window.addEventListener(leaveRequestEvent, listen);
    return () => window.removeEventListener(leaveRequestEvent, listen);
  }, []);

  return (
    <Dialog
      open={!!request}
      onOpenChange={(open) => {
        if (!open) setRequest(undefined);
      }}
    >
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (!(focus.current instanceof HTMLElement) || !focus.current.isConnected) return;
          event.preventDefault();
          focus.current.focus();
        }}
      >
        <DialogTitle>Leave without saving?</DialogTitle>
        <DialogDescription>Your changes on this page are not saved.</DialogDescription>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setRequest(undefined)}>
            Stay
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              setRequest(undefined);
              request?.follow();
            }}
          >
            Leave
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
