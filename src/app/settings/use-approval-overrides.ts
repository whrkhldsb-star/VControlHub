import { useState } from "react";

import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { APPROVAL_OVERRIDE_CONFLICT, POLICY_TAG_REGEX } from "@/lib/command/approval-policy";
import { APPROVAL_POLICY_SETTING_KEYS } from "@/lib/settings/command-policy";
import { ApiError } from "@/lib/http/api-client-error";
import { refusalSentence } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import {
  concretePlatformValue,
  draftBody,
  draftChanged,
  draftFromRow,
  EMPTY_DRAFT,
  STRICTNESS,
  type ApprovalOverrideRow,
  type ApprovalOverridesList,
  type Draft,
} from "./approval-override-draft";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: ApprovalOverridesList };

export function useApprovalOverrides(savedSettings: Record<string, string> = {}) {
  // The page refreshes server props after a save. Edits in the form are still drafts.
  const revision = JSON.stringify(APPROVAL_POLICY_SETTING_KEYS.map((key) => savedSettings[key]));
  const { t } = useI18n();
  const list = useApiResource<ApprovalOverridesList>({
    key: `approval-overrides:${revision}`,
    fetcher: (signal) => api.get<ApprovalOverridesList>("/api/settings/approval-overrides", { signal }),
    errorFallback: t("settingsPage.approvalOverrides.loadFailed"),
  });
  // Read again, the list shows as loading until it is back: what it said before may be what changed.
  const load: LoadState = list.error !== null
    ? { status: "error", message: list.error }
    : !list.loading && list.data ? { status: "ready", data: list.data } : { status: "loading" };
  const [draft, setDraft] = useState<Draft | null>(null);
  // What the form started from: a Cancel with changes asks before throwing them away.
  const [initialDraft, setInitialDraft] = useState<Draft | null>(null);
  const { run, busyKey, error, setError } = useAsyncAction();
  const [conflict, setConflict] = useState(false);
  // The rule an edit was refused for (409): the draft stays, shown beside the latest saved values.
  const [conflictRuleId, setConflictRuleId] = useState<string | null>(null);
  // Confirmation belongs to the exact row the administrator saw. A new list needs a new decision.
  const [deleteTarget, setDeleteTarget] = useState<ApprovalOverrideRow | null>(null);

  const requestDelete = (row: ApprovalOverrideRow | null) => {
    setError(null);
    setDeleteTarget(row);
  };

  const reload = () => void list.reload();

  const data = load.status === "ready" ? load.data : null;
  const platform = data?.platform ?? null;

  const openDraft = (next: Draft) => {
    requestDelete(null);
    setConflict(false);
    setConflictRuleId(null);
    setDraft(next);
    setInitialDraft(next);
  };

  const startCreate = () => openDraft({ ...EMPTY_DRAFT });

  const startEdit = (row: ApprovalOverrideRow) => openDraft(draftFromRow(row));

  const closeDraft = () => {
    setDraft(null);
    setInitialDraft(null);
    setConflictRuleId(null);
  };

  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
    dirty: Boolean(draft && initialDraft && draftChanged(draft, initialDraft)),
    onDiscard: closeDraft,
    copy: {
      title: t("settingsPage.approvalOverrides.discardTitle"),
      description: t("settingsPage.approvalOverrides.discardBody"),
      stay: t("settingsPage.approvalOverrides.keepEditing"),
      discard: t("settingsPage.approvalOverrides.discardConfirm"),
    },
  });

  const validationError = (value: Draft): string | null => {
    if (value.scope !== "tag" && !value.teamId) return t("settingsPage.approvalOverrides.error.customerRequired");
    if (value.scope !== "customer" && !POLICY_TAG_REGEX.test(value.serverTag.trim().toLowerCase())) {
      return t("settingsPage.approvalOverrides.error.tagInvalid");
    }
    if (
      platform &&
      value.scope === "tag" &&
      value.deployApprovalPolicy &&
      STRICTNESS[value.deployApprovalPolicy] < STRICTNESS[concretePlatformValue(platform, "deployApprovalPolicy")]
    ) {
      return t("settingsPage.approvalOverrides.tagNoDeployRelax");
    }
    const body = draftBody(value);
    const anyField = body.commandApprovalPolicy || body.aiCommandApprovalPolicy || body.deployApprovalPolicy
      || body.aiMaxAutomationMode || body.aiFullAutoAllowCritical === false;
    if (!anyField) return t("settingsPage.approvalOverrides.error.emptyOverride");
    return null;
  };

  const save = () => run("save", async () => {
    // Decide about the values saved meanwhile first: the same version would be refused again.
    if (!draft || conflictRuleId) return;
    const problem = validationError(draft);
    if (problem) {
      setError(problem);
      return;
    }
    try {
      const body = draftBody(draft);
      if (draft.id) {
        await api.patch(`/api/settings/approval-overrides/${draft.id}`, {
          ...body,
          // Compare-and-swap: the version this edit started from.
          expectedVersion: draft.version,
        });
      } else {
        await api.post("/api/settings/approval-overrides", body);
      }
      closeDraft();
      setConflict(false);
      reload();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
      if (draft.id && refusalSentence(error.body) !== APPROVAL_OVERRIDE_CONFLICT.scope) {
        // Someone saved this rule since the form opened: keep the draft and show what they saved beside it.
        setConflictRuleId(draft.id);
        reload();
      } else {
        setError(t("settingsPage.approvalOverrides.error.scopeExists"));
      }
    }
  }, { fallback: t("settingsPage.approvalOverrides.saveFailed") });

  const remove = () => run("delete", async () => {
    if (!deleteTarget || !data?.overrides.includes(deleteTarget)) return;
    try {
      await api.delete(`/api/settings/approval-overrides/${deleteTarget.id}`, {
        body: JSON.stringify({ expectedVersion: deleteTarget.version }),
      });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
      setConflict(true);
    }
    setDeleteTarget(null);
    reload();
  }, { fallback: t("settingsPage.approvalOverrides.deleteFailed") });

  // The rule as saved by someone else since the edit began (null once it was deleted meanwhile).
  const conflictLatest = conflictRuleId && data ? data.overrides.find((row) => row.id === conflictRuleId) ?? null : null;

  const keepDraft = () => {
    if (!draft) return;
    setDraft(conflictLatest ? { ...draft, version: conflictLatest.version } : { ...draft, id: null, version: null });
    setInitialDraft(conflictLatest ? draftFromRow(conflictLatest) : EMPTY_DRAFT);
    setConflictRuleId(null);
  };

  return {
    load,
    data,
    platform,
    reload,
    draft,
    setDraft,
    startCreate,
    startEdit,
    requestCancel: requestDiscard,
    discardDialog,
    saving: busyKey === "save",
    save,
    error,
    conflict,
    setConflict,
    conflictRuleId,
    conflictLatest,
    keepDraft,
    deleteTarget,
    requestDelete,
    deleting: busyKey === "delete",
    remove,
  };
}
