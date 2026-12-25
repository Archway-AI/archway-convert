import type { ConsoleFrame } from "@archwayai/console-kit/frame";
import { useEffect, useState } from "react";
import { adminFetch } from "./admin-fetch";

/** Console's answer, why there is none, or "none" when people do not sign in through Console. */
export type ConsoleFrameState = ConsoleFrame | "loading" | "unavailable" | "none";

/** Console sends paths in Console. The menu needs whole addresses. */
function withConsoleAddress(frame: ConsoleFrame, consoleUrl: string): ConsoleFrame {
  const at = (path: string) => `${consoleUrl}${path}`;
  const { home, stores, attention, people, orgSettings, mySettings } = frame.links;
  return {
    ...frame,
    links: {
      home: at(home),
      stores: at(stores),
      attention: at(attention),
      people: people === null ? null : at(people),
      orgSettings: orgSettings === null ? null : at(orgSettings),
      mySettings: at(mySettings),
    },
  };
}

/** Console's answer, and the store of the sign-in that it was read with. */
interface FrameRead {
  readonly frame: ConsoleFrame | "unavailable";
  readonly tenantId?: string | undefined;
}

async function loadConsoleFrame(): Promise<FrameRead> {
  try {
    const response = await adminFetch("/api/console/frame");
    const { frame, consoleUrl, tenantId } = (await response.json()) as {
      readonly frame?: ConsoleFrame | null;
      readonly consoleUrl?: string | null;
      readonly tenantId?: string;
    };
    const usable = response.ok && frame && consoleUrl;
    return { frame: usable ? withConsoleAddress(frame, consoleUrl) : "unavailable", tenantId };
  } catch {
    return { frame: "unavailable" };
  }
}

/** `tenantId` is the store of the page in the frame, when the page says one. */
export function useConsoleFrame(consoleSignIn: boolean, tenantId?: string): ConsoleFrameState {
  const [read, setRead] = useState<FrameRead>();
  // Read once, and again for a page of another store than the frame on hand was read for. Another tab
  // can sign this browser in to that store without reloading this one.
  const due = !read ? "first" : tenantId && tenantId !== read.tenantId ? tenantId : "";
  useEffect(() => {
    if (!consoleSignIn || !due) return;
    let current = true;
    void loadConsoleFrame().then((next) => {
      if (current) setRead(next);
    });
    return () => {
      current = false;
    };
  }, [consoleSignIn, due]);
  if (!consoleSignIn) return "none";
  if (!read) return "loading";
  // The frame of another store is not shown, since it may name another organization.
  return due && read.frame !== "unavailable" ? "loading" : read.frame;
}
