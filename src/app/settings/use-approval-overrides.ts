import { useState } from "react";

import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { APPROVAL_OVERRIDE_CONFLICT, POLICY_TAG_REGEX } from "@/lib/command/approval-policy";
import { APPROVAL_POLICY_SETTING_KEYS } from "@/lib/settings/command-policy";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage, refusalSentence } from "@/lib/http/error-message";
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
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  // The rule an edit was refused for (409): the draft stays, shown beside the latest saved values.
  const [conflictRuleId, setConflictRuleId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const reload = () => void list.reload();

  const data = load.status === "ready" ? load.data : null;
  const platform = data?.platform ?? null;

  const openDraft = (next: Draft) => {
    setFormError(null);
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
    setConfirmDiscard(false);
  };

  /** Cancel: a draft with changes is only thrown away once confirmed. */
  const requestCancel = () => {
    if (draft && initialDraft && draftChanged(draft, initialDraft)) setConfirmDiscard(true);
    else closeDraft();
  };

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

  /** A delete refused because the rule changed meanwhile: the list is read again. */
  const handleConflict = () => {
    setConflict(true);
    closeDraft();
    reload();
  };

  const save = async () => {
    if (!draft) return;
    // Decide about the values saved meanwhile first: the same version would be refused again.
    if (conflictRuleId) return;
    const problem = validationError(draft);
    if (problem) {
      setFormError(problem);
      return;
    }
    setSaving(true);
    setFormError(null);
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
      const conflict = error instanceof ApiError && error.status === 409;
      if (conflict && draft.id && refusalSentence(error.body) !== APPROVAL_OVERRIDE_CONFLICT.scope) {
        // Someone saved this rule since the form opened: keep the draft and show what they saved beside it.
        setConflictRuleId(draft.id);
        reload();
      } else if (conflict) {
        setFormError(t("settingsPage.approvalOverrides.error.scopeExists"));
      } else {
        setFormError(getErrorMessage(error, t("settingsPage.approvalOverrides.saveFailed")));
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async (row: ApprovalOverrideRow) => {
    setDeletingId(row.id);
    try {
      await api.delete(`/api/settings/approval-overrides/${row.id}`, {
        body: JSON.stringify({ expectedVersion: row.version }),
      });
      setConfirmDeleteId(null);
      reload();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setConfirmDeleteId(null);
        handleConflict();
      } else {
        setFormError(getErrorMessage(error, t("settingsPage.approvalOverrides.deleteFailed")));
      }
    } finally {
      setDeletingId(null);
    }
  };

  // The rule as saved by someone else since the edit began (null once it was deleted meanwhile).
  const conflictLatest = conflictRuleId && data ? data.overrides.find((row) => row.id === conflictRuleId) ?? null : null;

  const keepDraft = () => {
    if (!draft) return;
    setDraft(conflictLatest ? { ...draft, version: conflictLatest.version } : { ...draft, id: null, version: null });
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
    closeDraft,
    requestCancel,
    confirmDiscard,
    setConfirmDiscard,
    saving,
    save,
    formError,
    conflict,
    setConflict,
    conflictRuleId,
    conflictLatest,
    keepDraft,
    confirmDeleteId,
    setConfirmDeleteId,
    deletingId,
    remove,
  };
}
