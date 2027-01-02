"use client";
import { createPortal } from "react-dom";
import { PageActions } from "@archwayai/ui/frame";
import { useCallback, useLayoutEffect, useContext } from "react";
import {
  EmbeddedStoreSlot,
  FrameBackContext,
  DraftSlotContext,
  EditorNoticeSlotContext,
  FrameTitleContext,
} from "./app/workspace";
import type { ReactNode } from "react";
import { Badge } from "@archwayai/ui/ui";
import { ArrowLeft, Store } from "lucide-react";
import { PageTitle, WorkspaceLink, WorkspaceStateSync } from "./app/workspace";

/**
 * The page title bar: the verified store on live pages, "Sample data" on preview ones. Pages render
 * it on pending pages too. Only a loaded page can report its state to the shell.
 */
export function PageHeader({
  title,
  sample,
  pending = false,
  preview = false,
  sampleInActions = false,
  draftInNotice = false,
  shopDomain,
  children,
  back,
  onBack,
  editorDirty,
}: {
  title: string;
  editorDirty?: boolean | undefined;
  sample: boolean;
  pending?: boolean;
  preview?: boolean;
  sampleInActions?: boolean;
  draftInNotice?: boolean;
  shopDomain?: string | undefined;
  children?: ReactNode;
  onBack?: (() => void) | undefined;
  back?: { label: string; href: string };
}) {
  const registerBack = useContext(FrameBackContext);
  useLayoutEffect(() => {
    if (!onBack || !registerBack) return;
    registerBack(onBack);
    return () => registerBack(undefined);
  }, [onBack, registerBack]);
  const slot = useContext(DraftSlotContext);
  const frame = useContext(FrameTitleContext);
  const storeSlot = useContext(EmbeddedStoreSlot);
  const identity = !sample && shopDomain && (
    <span className="store-identity">
      <Store size={15} aria-hidden="true" />
      <span className="sr-only">Store: </span>
      {shopDomain}
    </span>
  );
  const setNoticeSlot = useContext(EditorNoticeSlotContext);
  const notice = useCallback(
    (node: HTMLDivElement | null) => {
      setNoticeSlot(
        node && editorDirty !== undefined ? { dirty: editorDirty, noticeSlot: node } : null,
      );
    },
    [editorDirty, setNoticeSlot],
  );
  const editorNotice = editorDirty !== undefined && <div className="draft-slot" ref={notice} />;
  const draftActions = <div ref={slot} className="draft-slot" />;
  const status = !pending && (
    <WorkspaceStateSync state={preview ? "preview" : sample ? "sample" : "live"} />
  );
  if (frame !== null)
    return (
      <>
        {status}
        <PageActions
          title={title}
          back={back ?? null}
          titleBadge={sample && !sampleInActions ? <Badge>Sample data</Badge> : null}
        >
          {sample && sampleInActions && <Badge className="font-normal">Sample data</Badge>}
          {children}
          {!draftInNotice && draftActions}
        </PageActions>
        {editorNotice}
      </>
    );
  return (
    <>
      {back && onBack ? (
        <button className="back-link" type="button" onClick={onBack}>
          <ArrowLeft size={17} aria-hidden="true" />
          {back.label}
        </button>
      ) : (
        back && (
          <WorkspaceLink className="back-link" href={back.href}>
            <ArrowLeft size={17} aria-hidden="true" />
            {back.label}
          </WorkspaceLink>
        )
      )}
      <div className="between page-header">
        {status}
        <PageTitle>{title}</PageTitle>
        <div className="row">
          {sample && <Badge>Sample data</Badge>}
          {storeSlot && identity ? createPortal(identity, storeSlot) : identity}
          {children}
          {editorDirty !== undefined && draftActions}
        </div>
      </div>
      {editorNotice}
    </>
  );
}
