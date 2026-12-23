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

async function loadConsoleFrame(): Promise<ConsoleFrame | "unavailable"> {
  try {
    const response = await adminFetch("/api/console/frame");
    const { frame, consoleUrl } = (await response.json()) as {
      readonly frame?: ConsoleFrame | null;
      readonly consoleUrl?: string | null;
    };
    return response.ok && frame && consoleUrl
      ? withConsoleAddress(frame, consoleUrl)
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

export function useConsoleFrame(consoleSignIn: boolean): ConsoleFrameState {
  const [read, setRead] = useState<ConsoleFrame | "unavailable">();
  useEffect(() => {
    if (!consoleSignIn) return;
    let current = true;
    void loadConsoleFrame().then((next) => {
      if (current) setRead(next);
    });
    return () => {
      current = false;
    };
  }, [consoleSignIn]);
  return consoleSignIn ? (read ?? "loading") : "none";
}
