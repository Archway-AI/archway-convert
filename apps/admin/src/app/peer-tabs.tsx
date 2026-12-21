import { WorkspaceLink } from "./workspace";

export interface PeerTab {
  readonly href: string;
  readonly label: string;
  readonly active: boolean;
}

/** Links between sibling views of one area. Plain links, so read-only pages stay read-only. */
export function PeerTabs({ label, tabs }: { label: string; tabs: readonly PeerTab[] }) {
  return (
    <nav aria-label={label} className="peer-tabs">
      {tabs.map((tab) => (
        <WorkspaceLink
          key={tab.href}
          href={tab.href}
          aria-current={tab.active ? "page" : undefined}
        >
          {tab.label}
        </WorkspaceLink>
      ))}
    </nav>
  );
}
