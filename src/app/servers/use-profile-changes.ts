"use client";

import { useState, useTransition } from "react";

import { useServerForm } from "./use-server-form";

/** The profile change under way below the action row, chosen from the "⋯" menu. */
type ProfileSection = "edit" | "toggle" | "hostKey" | "delete" | null;

/**
 * What the "⋯" menu of a server starts. Enabling and deleting begin at once (deleting by looking up what still uses
 * the server; its name is asked for after that), disabling is asked once. The result, or what is still to be asked,
 * appears below the row.
 */
export function useProfileChanges({ serverId, editing, openEditor, requestDiscard }: {
  serverId: string;
  /** The edit form is open: it is asked about before anything else begins. */
  editing: boolean;
  openEditor: () => void;
  requestDiscard: () => void;
}) {
  const [toggleState, toggleAction, resetToggle] = useServerForm("toggle");
  const [deleteState, deleteAction, resetDelete] = useServerForm("delete");
  const [section, setSection] = useState<ProfileSection>(null);
  const [working, startWork] = useTransition();
  const [confirmingDisable, setConfirmingDisable] = useState(false);

  const choose = (next: Exclude<ProfileSection, null>) => {
    if (editing && next !== "edit") {
      requestDiscard();
      return false;
    }
    if (next === "edit") openEditor();
    setSection(next);
    return true;
  };
  const send = (action: (data: FormData) => Promise<void>, fields: Record<string, string> = {}) => {
    const data = new FormData();
    for (const [name, value] of Object.entries({ serverId, ...fields })) data.set(name, value);
    return action(data);
  };

  return {
    section, working, confirmingDisable, choose,
    toggleState, toggleAction, deleteState, deleteAction,
    close: () => {
      resetToggle();
      resetDelete();
      setConfirmingDisable(false);
      setSection(null);
    },
    enable: () => {
      if (!choose("toggle")) return;
      resetToggle();
      startWork(() => send(toggleAction, { enabled: "true" }));
    },
    askToDisable: () => {
      if (choose("toggle")) setConfirmingDisable(true);
    },
    disable: async () => {
      resetToggle();
      await send(toggleAction, { enabled: "false" });
      setConfirmingDisable(false);
    },
    askToDelete: () => {
      if (!choose("delete")) return;
      resetDelete();
      startWork(() => send(deleteAction));
    },
  };
}
