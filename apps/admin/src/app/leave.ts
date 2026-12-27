import { useEffect } from "react";

export function mayLeave() {
  return window.dispatchEvent(new Event("convert-leave", { cancelable: true }));
}

export interface LeaveRequest {
  readonly follow: () => void;
  readonly focus: Element | null;
}

export const leaveRequestEvent = "convert-leave-request";

export function requestLeave(follow: () => void) {
  if (!dirtyForms) {
    follow();
    return;
  }
  const request = new CustomEvent<LeaveRequest>(leaveRequestEvent, {
    cancelable: true,
    detail: { follow, focus: document.activeElement },
  });
  if (window.dispatchEvent(request) && ask()) follow();
}

// The JSON editor and its builders can both be dirty. Install only one set of listeners.
let dirtyForms = 0;
export function maySwitchTabs() {
  return !dirtyForms || window.confirm("Switch tabs? Your unsaved edits will stay on this page.");
}
let uninstall: (() => void) | undefined;
export function useUnsavedEdits(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    if (++dirtyForms === 1) uninstall = install();
    return () => {
      if (--dirtyForms === 0) {
        uninstall?.();
        uninstall = undefined;
      }
    };
  }, [dirty]);
}
function unload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}
function ask() {
  return window.confirm("Leave without saving? Your unsaved edits will be lost.");
}
function guard(event: Event) {
  if (!ask()) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}
let following: HTMLAnchorElement | null = null;
function link(event: MouseEvent) {
  if (
    event.defaultPrevented ||
    event.button ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const a = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
  if (
    a &&
    a !== following &&
    !a.download &&
    a.target !== "_blank" &&
    a.origin === location.origin &&
    a.href !== location.href
  ) {
    event.preventDefault();
    event.stopImmediatePropagation();
    requestLeave(() => {
      if (!a.isConnected) return;
      following = a;
      try {
        a.click();
      } finally {
        following = null;
      }
    });
  }
}
function install() {
  // A traversal changes the URL before popstate. Keep Next on the current tree if cancelled.
  const here = location.href;
  const navigation = (
    window as Window & { navigation?: EventTarget & { currentEntry?: { index: number } } }
  ).navigation;
  const index = navigation?.currentEntry?.index;
  // Next can unmount the editor before popstate. Cancel same-document Back at its source.
  let approved: string | undefined;
  function navigate(event: Event) {
    const { navigationType, destination } = event as Event & {
      navigationType: string;
      destination: { sameDocument: boolean; url: string };
    };
    if (
      navigationType !== "traverse" ||
      !event.cancelable ||
      !destination.sameDocument ||
      destination.url === here
    )
      return;
    guard(event);
    approved = event.defaultPrevented ? undefined : destination.url;
  }
  navigation?.addEventListener("navigate", navigate, true);
  let restoring = false;
  function back(event: PopStateEvent) {
    const allowed = approved === location.href;
    approved = undefined;
    if (allowed) return;
    if (restoring) {
      event.stopImmediatePropagation();
      restoring = false;
      return;
    }
    if (location.href === here || ask()) return;
    event.stopImmediatePropagation();
    const now = navigation?.currentEntry?.index;
    restoring = true;
    history.go(index !== undefined && now !== undefined && index !== now ? index - now : 1);
  }
  window.addEventListener("convert-leave", guard);
  window.addEventListener("click", link, true);
  window.addEventListener("beforeunload", unload);
  window.addEventListener("popstate", back, true);
  return () => {
    navigation?.removeEventListener("navigate", navigate, true);
    window.removeEventListener("convert-leave", guard);
    window.removeEventListener("click", link, true);
    window.removeEventListener("beforeunload", unload);
    window.removeEventListener("popstate", back, true);
  };
}
