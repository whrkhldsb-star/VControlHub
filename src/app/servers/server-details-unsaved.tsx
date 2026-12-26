"use client";

import { createContext, useContext, useImperativeHandle, useLayoutEffect, useState, type ReactNode, type Ref } from "react";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";

type DetailsGuard = {
  setDirtyCount: React.Dispatch<React.SetStateAction<number>>;
  requestAction: (action: () => void) => void;
};

const DetailsContext = createContext<DetailsGuard | null>(null);

/** Closing or connecting leaves both the profile and the backup forms. Ask once for the whole dialog. */
export function ServerDetailsUnsavedProvider({ closeGuard, children }: {
  closeGuard?: Ref<(close: () => void) => void>;
  children: ReactNode;
}) {
  const [dirtyCount, setDirtyCount] = useState(0);
  const { requestAction, discardDialog } = useUnsavedChangesGuard({ dirty: dirtyCount > 0 });
  useImperativeHandle(closeGuard, () => requestAction, [requestAction]);

  return (
    <DetailsContext.Provider value={{ setDirtyCount, requestAction }}>
      {children}
      {discardDialog}
    </DetailsContext.Provider>
  );
}

export function useDetailsUnsavedGuard(dirty: boolean) {
  const shared = useContext(DetailsContext);
  const setDirtyCount = shared?.setDirtyCount;
  useLayoutEffect(() => {
    if (!dirty || !setDirtyCount) return;
    setDirtyCount(count => count + 1);
    return () => setDirtyCount(count => count - 1);
  }, [dirty, setDirtyCount]);

  const local = useUnsavedChangesGuard({ dirty: !shared && dirty });
  const requestAction = shared?.requestAction ?? local.requestAction;
  // Cancelling a single editor discards only that editor's changes.
  function confirmLocalDiscard(changed: boolean, discard: () => void) {
    if (changed) requestAction(discard);
    else discard();
  }

  return { requestAction, confirmLocalDiscard, discardDialog: shared ? null : local.discardDialog };
}
