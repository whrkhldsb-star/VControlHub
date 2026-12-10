"use client";

/**
 * Layered approval & AI policy overrides (R20 Item 1), for platform administrators only.
 *
 * A rule targets a customer (`team:<id>`), a server policy tag (`tag:<t>`) or both (`team:<id>|tag:<t>`) and
 * sets any of the five policy fields; a field left empty inherits the platform default. Precedence per server:
 * customer + tag > tag > customer > platform, strictest-wins across the servers of one request. The page marks
 * every field a rule RELAXES below the platform default; the AI ceiling fields can only tighten (an AI ceiling
 * above the platform's has no effect, and critical actions in full auto can never be re-allowed), and a tag
 * rule never relaxes deployment approval. Saving an edit sends the version it started from: a rule changed
 * meanwhile is refused (409). The edit stays in the form, beside the values saved since, until the administrator
 * keeps it (the next save overwrites) or takes the latest values: the draft used to be thrown away.
 *
 * "Preview effective policy" asks the server which rules apply to chosen servers and what results; servers are
 * picked by name, customer or tag (the preview used to ask for raw server ids).
 */
import { useEffect, useId, useMemo, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AlertTriangle, Pencil, Plus, RefreshCw, Trash2, X } from "@/components/icons";
import { Badge, Notice } from "@/components/ui-primitives";
import { csrfFetch } from "@/lib/auth/csrf-client";
import {
  overrideRelaxes,
  POLICY_TAG_REGEX,
  type ApprovalPolicyMode,
  type ApprovalPolicySnapshot,
  type MaxAiAutomationMode,
  type OverrideField,
} from "@/lib/command/approval-policy";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

type Scope = "customer" | "tag" | "customer_tag";

export type ApprovalOverrideRow = {
  id: string;
  version: number;
  scopeKey: string;
  teamId: string | null;
  teamName: string | null;
  teamDeleted: boolean;
  serverTag: string | null;
  commandApprovalPolicy: ApprovalPolicyMode | null;
  aiCommandApprovalPolicy: ApprovalPolicyMode | null;
  deployApprovalPolicy: ApprovalPolicyMode | null;
  aiMaxAutomationMode: MaxAiAutomationMode | null;
  aiFullAutoAllowCritical: false | null;
  description: string | null;
  enabled: boolean;
  relaxes: OverrideField[];
};

export type ApprovalOverridesList = {
  overrides: ApprovalOverrideRow[];
  platform: ApprovalPolicySnapshot;
  customers: Array<{ id: string; name: string; deleted: boolean }>;
  knownPolicyTags: string[];
  canManageAiCeilings: boolean;
  limits?: { maxRules: number };
};

type ResolvePreview = {
  policies: ApprovalPolicySnapshot;
  platform: ApprovalPolicySnapshot;
  overridden: boolean;
  degraded: boolean;
  matchedRules: Array<{ id: string; scope: Scope; scopeKey: string; fields: OverrideField[]; serverIds: string[] }>;
  perTarget: Array<{ serverId: string; command: ApprovalPolicyMode; ai: ApprovalPolicyMode; deploy: ApprovalPolicyMode; aiMaxAutomationMode: MaxAiAutomationMode; aiFullAutoAllowCritical: boolean; ruleIds: string[] }>;
  servers: Array<{ id: string; name: string; host: string; teamName: string | null; policyTags: string[] }>;
};

type Draft = {
  id: string | null;
  version: number | null;
  scope: Scope;
  teamId: string;
  serverTag: string;
  commandApprovalPolicy: "" | ApprovalPolicyMode;
  aiCommandApprovalPolicy: "" | ApprovalPolicyMode;
  deployApprovalPolicy: "" | ApprovalPolicyMode;
  aiMaxAutomationMode: "" | MaxAiAutomationMode;
  aiFullAutoAllowCritical: "" | "false";
  description: string;
  enabled: boolean;
};

const POLICY_MODES: ApprovalPolicyMode[] = ["always", "high_risk", "never"];
/**
 * The AI ceilings an override offers: the three tiers of the assistant (Manual, Auto, Full auto). A legacy `plan`
 * ceiling stays valid; it is listed only while a rule already holds it, as the read-only form of Manual.
 */
const MAX_MODES: MaxAiAutomationMode[] = ["confirm", "auto", "full_auto"];
/** The assistant's tier a ceiling value is named after (the composer uses the same words). */
const CEILING_TIER: Record<MaxAiAutomationMode, "PLAN_ONLY" | "ASSISTED" | "AUTO" | "FULL_AUTO"> = {
  plan: "PLAN_ONLY",
  confirm: "ASSISTED",
  auto: "AUTO",
  full_auto: "FULL_AUTO",
};
const STRICTNESS: Record<ApprovalPolicyMode, number> = { never: 0, high_risk: 1, always: 2 };
const MAX_MODE_RANK: Record<MaxAiAutomationMode, number> = { plan: 0, confirm: 1, auto: 2, full_auto: 3 };

const APPROVAL_FIELDS = [
  { field: "commandApprovalPolicy", labelKey: "settingsClient.field.command.approvalPolicy.label" },
  { field: "aiCommandApprovalPolicy", labelKey: "settingsClient.field.ai.commandApprovalPolicy.label" },
  { field: "deployApprovalPolicy", labelKey: "settingsClient.field.deploy.approvalPolicy.label" },
] as const;

const EMPTY_DRAFT: Draft = {
  id: null,
  version: null,
  scope: "customer",
  teamId: "",
  serverTag: "",
  commandApprovalPolicy: "",
  aiCommandApprovalPolicy: "",
  deployApprovalPolicy: "",
  aiMaxAutomationMode: "",
  aiFullAutoAllowCritical: "",
  description: "",
  enabled: true,
};

/** The platform default of a field as it applies (an `inherit` AI / deploy policy means the command policy). */
export function concretePlatformValue(platform: ApprovalPolicySnapshot, field: (typeof APPROVAL_FIELDS)[number]["field"]): ApprovalPolicyMode {
  if (field === "commandApprovalPolicy") return platform.commandApprovalPolicy;
  const value = platform[field];
  return value === "inherit" ? platform.commandApprovalPolicy : value;
}

function draftFromRow(row: ApprovalOverrideRow): Draft {
  return {
    id: row.id,
    version: row.version,
    scope: row.teamId && row.serverTag ? "customer_tag" : row.teamId ? "customer" : "tag",
    teamId: row.teamId ?? "",
    serverTag: row.serverTag ?? "",
    commandApprovalPolicy: row.commandApprovalPolicy ?? "",
    aiCommandApprovalPolicy: row.aiCommandApprovalPolicy ?? "",
    deployApprovalPolicy: row.deployApprovalPolicy ?? "",
    aiMaxAutomationMode: row.aiMaxAutomationMode ?? "",
    aiFullAutoAllowCritical: row.aiFullAutoAllowCritical === false ? "false" : "",
    description: row.description ?? "",
    enabled: row.enabled,
  };
}

function draftBody(draft: Draft): {
  teamId: string | null;
  serverTag: string | null;
  commandApprovalPolicy: ApprovalPolicyMode | null;
  aiCommandApprovalPolicy: ApprovalPolicyMode | null;
  deployApprovalPolicy: ApprovalPolicyMode | null;
  aiMaxAutomationMode: MaxAiAutomationMode | null;
  aiFullAutoAllowCritical: false | null;
  description: string | null;
  enabled: boolean;
} {
  const usesTeam = draft.scope !== "tag";
  const usesTag = draft.scope !== "customer";
  return {
    teamId: usesTeam ? draft.teamId || null : null,
    serverTag: usesTag ? draft.serverTag.trim().toLowerCase() || null : null,
    commandApprovalPolicy: draft.commandApprovalPolicy || null,
    aiCommandApprovalPolicy: draft.aiCommandApprovalPolicy || null,
    deployApprovalPolicy: draft.deployApprovalPolicy || null,
    aiMaxAutomationMode: draft.aiMaxAutomationMode || null,
    aiFullAutoAllowCritical: draft.aiFullAutoAllowCritical === "false" ? false : null,
    description: draft.description.trim() || null,
    enabled: draft.enabled,
  };
}

/** Fields of a draft that relax the platform default (shown as a warning before saving). */
export function draftRelaxes(draft: Draft, platform: ApprovalPolicySnapshot): OverrideField[] {
  const body = draftBody(draft);
  return overrideRelaxes({ id: draft.id ?? "draft", version: draft.version ?? 1, ...body }, platform);
}

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: ApprovalOverridesList };

/** A server the preview can be asked about (listed by the settings page for platform administrators). */
export type PolicyPreviewServer = { id: string; name: string; host: string; teamName: string | null; policyTags: string[] };

/** The preview resolves at most this many servers at once (the API's limit). */
const PREVIEW_SERVER_LIMIT = 100;
/** Matches listed under the search field. */
const PREVIEW_MATCH_LIMIT = 20;

/** Servers whose name, address, customer or policy tag contains the query (all words of it). */
export function matchPreviewServers(servers: readonly PolicyPreviewServer[], query: string, exclude: ReadonlySet<string> = new Set()): PolicyPreviewServer[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return servers.filter((server) => {
    if (exclude.has(server.id)) return false;
    const text = [server.name, server.host, server.teamName ?? "", ...server.policyTags].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Whether the draft differs from what the form started with (a Cancel then asks first). */
export function draftChanged(draft: Draft, initial: Draft): boolean {
  return draft.scope !== initial.scope || JSON.stringify(draftBody(draft)) !== JSON.stringify(draftBody(initial));
}

export function ApprovalOverridesSection({ serverOptions = [] }: { serverOptions?: PolicyPreviewServer[] } = {}) {
  const { t } = useI18n();
  const formId = useId();
  const [reloadToken, setReloadToken] = useState(0);
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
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
  const [previewQuery, setPreviewQuery] = useState("");
  const [previewSelection, setPreviewSelection] = useState<string[]>([]);
  const [preview, setPreview] = useState<ResolvePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const serversById = useMemo(() => new Map(serverOptions.map((server) => [server.id, server])), [serverOptions]);
  const previewMatches = useMemo(
    () => matchPreviewServers(serverOptions, previewQuery, new Set(previewSelection)).slice(0, PREVIEW_MATCH_LIMIT),
    [serverOptions, previewQuery, previewSelection],
  );

  useEffect(() => {
    const controller = new AbortController();
    csrfFetch<ApprovalOverridesList>("/api/settings/approval-overrides", { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setLoad({ status: "ready", data });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoad({ status: "error", message: getErrorMessage(error, t("settingsPage.approvalOverrides.loadFailed")) });
      });
    return () => controller.abort();
  }, [reloadToken, t]);

  const reload = () => {
    setLoad({ status: "loading" });
    setReloadToken((token) => token + 1);
  };

  const data = load.status === "ready" ? load.data : null;
  const customersById = useMemo(() => new Map((data?.customers ?? []).map((customer) => [customer.id, customer])), [data]);
  const optionLabel = (value: string) => t(`settingsClient.option.approval.${value}`);
  // An AI ceiling reads as the assistant's tier: Manual / Auto / Full auto (a legacy plan ceiling: Manual, read-only).
  const ceilingLabel = (value: string) => {
    const tier = CEILING_TIER[value as MaxAiAutomationMode];
    return tier ? t(`aiPage.mode.${tier}.label`) : optionLabel(value);
  };
  const inheritLabel = t("settingsPage.approvalOverrides.inherit");

  const scopeLabel = (row: Pick<ApprovalOverrideRow, "teamId" | "teamName" | "serverTag">) => {
    const customer = row.teamId ? row.teamName ?? customersById.get(row.teamId)?.name ?? row.teamId : null;
    if (customer && row.serverTag) return t("settingsPage.approvalOverrides.scope.customerTagValue", { customer, tag: row.serverTag });
    if (customer) return t("settingsPage.approvalOverrides.scope.customerValue", { customer });
    return t("settingsPage.approvalOverrides.scope.tagValue", { tag: row.serverTag ?? "" });
  };

  const fieldValue = (value: string | false | null, field: OverrideField) => {
    if (value === null) return inheritLabel;
    if (field === "aiFullAutoAllowCritical") return t("settingsPage.approvalOverrides.neverAllowCritical");
    if (field === "aiMaxAutomationMode") return ceilingLabel(String(value));
    return optionLabel(String(value));
  };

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
        await csrfFetch(`/api/settings/approval-overrides/${draft.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          // Compare-and-swap: the version this edit started from.
          body: JSON.stringify({ ...body, expectedVersion: draft.version }),
        });
      } else {
        await csrfFetch("/api/settings/approval-overrides", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      }
      closeDraft();
      setConflict(false);
      reload();
    } catch (error) {
      // A 409 is either another rule on the scope this one would take (create or edit), or — for an edit — a
      // newer version of this rule saved since the form opened.
      const scopeTaken = error instanceof ApiError && error.status === 409 && error.message === "scope_exists";
      if (error instanceof ApiError && error.status === 409 && draft.id && !scopeTaken) {
        // Someone saved this rule since the form opened: keep the draft and show what they saved beside it.
        setConflictRuleId(draft.id);
        reload();
      } else if (error instanceof ApiError && error.status === 409) {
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
      await csrfFetch(`/api/settings/approval-overrides/${row.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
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

  const addPreviewServer = (serverId: string) => {
    setPreviewSelection((current) => (current.includes(serverId) || current.length >= PREVIEW_SERVER_LIMIT ? current : [...current, serverId]));
    setPreviewQuery("");
    setPreviewError(null);
  };

  const removePreviewServer = (serverId: string) => {
    setPreviewSelection((current) => current.filter((id) => id !== serverId));
  };

  const runPreview = async () => {
    const serverIds = previewSelection.slice(0, PREVIEW_SERVER_LIMIT);
    if (serverIds.length === 0) {
      setPreviewError(t("settingsPage.approvalOverrides.preview.needServers"));
      setPreview(null);
      return;
    }
    setPreviewing(true);
    setPreviewError(null);
    try {
      const result = await csrfFetch<ResolvePreview>("/api/settings/approval-overrides/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverIds }),
      });
      setPreview(result);
    } catch (error) {
      setPreview(null);
      setPreviewError(getErrorMessage(error, t("settingsPage.approvalOverrides.preview.failed")));
    } finally {
      setPreviewing(false);
    }
  };

  const platform = data?.platform ?? null;
  const relaxed = draft && platform ? draftRelaxes(draft, platform) : [];
  const ceilingLocked = Boolean(data && !data.canManageAiCeilings);
  // The rule as saved by someone else since the edit began (null once it was deleted meanwhile).
  const conflictLatest = conflictRuleId && data ? data.overrides.find((row) => row.id === conflictRuleId) ?? null : null;

  return (
    <section
      id="approval-overrides"
      aria-labelledby={`${formId}-title`}
      data-tile
      className="scroll-mt-24 space-y-4 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={`${formId}-title`} className="ui-title-group">{t("settingsPage.approvalOverrides.title")}</h2>
          <p className="mt-1 text-[13px] leading-5 text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.description")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <ActionButton size="sm" variant="ghost" icon={<RefreshCw size={14} aria-hidden />} onClick={reload} disabled={load.status === "loading"}>
            {t("settingsPage.approvalOverrides.reload")}
          </ActionButton>
          <ActionButton size="sm" variant="secondary" icon={<Plus size={14} aria-hidden />} onClick={startCreate} disabled={!data || Boolean(draft)}>
            {t("settingsPage.approvalOverrides.add")}
          </ActionButton>
        </div>
      </div>

      {conflict ? (
        <Notice tone="warning" title={t("settingsPage.approvalOverrides.conflictTitle")} onDismiss={() => setConflict(false)} dismissLabel={t("common.close")}>
          {t("settingsPage.approvalOverrides.conflictBody")}
        </Notice>
      ) : null}
      {load.status === "error" ? <Notice tone="danger">{load.message}</Notice> : null}
      {load.status === "loading" ? <p className="text-sm text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.loading")}</p> : null}

      {platform ? (
        <p data-platform-defaults="" className="text-xs text-[var(--text-secondary)]">
          {t("settingsPage.approvalOverrides.platformDefaults", {
            command: optionLabel(concretePlatformValue(platform, "commandApprovalPolicy")),
            ai: optionLabel(concretePlatformValue(platform, "aiCommandApprovalPolicy")),
            deploy: optionLabel(concretePlatformValue(platform, "deployApprovalPolicy")),
            ceiling: ceilingLabel(platform.aiMaxAutomationMode),
            critical: optionLabel(String(platform.aiFullAutoAllowCritical)),
          })}
        </p>
      ) : null}

      {draft && data && platform ? (
        <form
          aria-label={t(draft.id ? "settingsPage.approvalOverrides.editAria" : "settingsPage.approvalOverrides.createAria")}
          className="space-y-3 rounded-lg border border-[var(--border)] p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {conflictRuleId ? (
            <Notice tone="warning" title={t("settingsPage.approvalOverrides.conflictDraftTitle")} data-testid="approval-override-conflict">
              {conflictLatest ? (
                <>
                  <p>{t("settingsPage.approvalOverrides.conflictDraftBody")}</p>
                  <p className="mt-2 font-medium text-[var(--text-primary)]">{t("settingsPage.approvalOverrides.conflictLatest")}{t("common.colon")}{scopeLabel(conflictLatest)}</p>
                  <dl className="mt-1 grid gap-x-4 gap-y-1 sm:grid-cols-2" data-conflict-latest={conflictLatest.id}>
                    {(["commandApprovalPolicy", "aiCommandApprovalPolicy", "deployApprovalPolicy", "aiMaxAutomationMode", "aiFullAutoAllowCritical"] as const).map((field) => (
                      <div key={field} data-field={field} className="flex flex-wrap gap-1">
                        <dt className="text-[var(--text-muted)]">{t(`settingsPage.approvalOverrides.field.${field}`)}{t("common.colon")}</dt>
                        <dd className="text-[var(--text-primary)]">{fieldValue(conflictLatest[field], field)}</dd>
                      </div>
                    ))}
                  </dl>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <ActionButton size="xs" variant="secondary" onClick={() => { setDraft({ ...draft, version: conflictLatest.version }); setConflictRuleId(null); }}>
                      {t("settingsPage.approvalOverrides.conflictKeepMine")}
                    </ActionButton>
                    <ActionButton size="xs" variant="ghost" onClick={() => openDraft(draftFromRow(conflictLatest))}>
                      {t("settingsPage.approvalOverrides.conflictUseLatest")}
                    </ActionButton>
                  </div>
                </>
              ) : (
                <>
                  <p>{t("settingsPage.approvalOverrides.conflictDeleted")}</p>
                  <ActionButton size="xs" variant="secondary" className="mt-2" onClick={() => { setDraft({ ...draft, id: null, version: null }); setConflictRuleId(null); }}>
                    {t("settingsPage.approvalOverrides.conflictSaveAsNew")}
                  </ActionButton>
                </>
              )}
            </Notice>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.scope.label")}</span>
              <select
                className={UI_INPUT}
                value={draft.scope}
                disabled={Boolean(draft.id)}
                onChange={(event) => {
                  const nextScope = event.target.value as Scope;
                  const platformDeploy = concretePlatformValue(platform, "deployApprovalPolicy");
                  const resetDeploy =
                    nextScope === "tag" &&
                    draft.deployApprovalPolicy !== "" &&
                    STRICTNESS[draft.deployApprovalPolicy] < STRICTNESS[platformDeploy];
                  setDraft({
                    ...draft,
                    scope: nextScope,
                    ...(resetDeploy ? { deployApprovalPolicy: "" } : {}),
                  });
                }}
              >
                <option value="customer">{t("settingsPage.approvalOverrides.scope.customer")}</option>
                <option value="tag">{t("settingsPage.approvalOverrides.scope.tag")}</option>
                <option value="customer_tag">{t("settingsPage.approvalOverrides.scope.customerTag")}</option>
              </select>
            </label>
            {draft.scope !== "tag" ? (
              <label className="space-y-1 text-xs">
                <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.customer")}</span>
                <select
                  className={UI_INPUT}
                  value={draft.teamId}
                  onChange={(event) => setDraft({ ...draft, teamId: event.target.value })}
                >
                  <option value="">{t("settingsPage.approvalOverrides.customerPlaceholder")}</option>
                  {data.customers.filter((customer) => !customer.deleted || customer.id === draft.teamId).map((customer) => (
                    <option key={customer.id} value={customer.id}>{customer.name}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {draft.scope !== "customer" ? (
              <label className="space-y-1 text-xs">
                <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.tag")}</span>
                <input
                  className={cn(UI_INPUT, "font-mono")}
                  value={draft.serverTag}
                  list={`${formId}-tags`}
                  maxLength={64}
                  placeholder="prod"
                  onChange={(event) => setDraft({ ...draft, serverTag: event.target.value })}
                />
                <datalist id={`${formId}-tags`}>
                  {data.knownPolicyTags.map((tag) => <option key={tag} value={tag} />)}
                </datalist>
              </label>
            ) : null}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {APPROVAL_FIELDS.map(({ field, labelKey }) => {
              const platformValue = concretePlatformValue(platform, field);
              // A tag rule may not relax deployment approval below the platform's.
              const lockRelax = field === "deployApprovalPolicy" && draft.scope === "tag";
              return (
                <label key={field} className="space-y-1 text-xs">
                  <span className="flex flex-wrap items-center gap-1.5 text-[var(--text-muted)]">
                    {t(labelKey)}
                    {relaxed.includes(field) ? <Badge tone="warning" data-relaxes={field}>{t("settingsPage.approvalOverrides.relaxesBadge")}</Badge> : null}
                  </span>
                  <select
                    className={UI_INPUT}
                    value={draft[field]}
                    onChange={(event) => setDraft({ ...draft, [field]: event.target.value as ApprovalPolicyMode | "" })}
                  >
                    <option value="">{t("settingsPage.approvalOverrides.inheritWithValue", { value: optionLabel(platformValue) })}</option>
                    {POLICY_MODES.map((mode) => (
                      <option key={mode} value={mode} disabled={lockRelax && STRICTNESS[mode] < STRICTNESS[platformValue]}>
                        {optionLabel(mode)}
                      </option>
                    ))}
                  </select>
                  {lockRelax ? <span className="block text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.tagNoDeployRelax")}</span> : null}
                </label>
              );
            })}
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsClient.field.ai.maxAutomationMode.label")}</span>
              <select
                className={UI_INPUT}
                value={draft.aiMaxAutomationMode}
                disabled={ceilingLocked}
                onChange={(event) => setDraft({ ...draft, aiMaxAutomationMode: event.target.value as MaxAiAutomationMode | "" })}
              >
                <option value="">{t("settingsPage.approvalOverrides.inheritWithValue", { value: ceilingLabel(platform.aiMaxAutomationMode) })}</option>
                {/* A legacy plan ceiling stays selectable while the rule holds it; new rules pick one of three tiers. */}
                {(draft.aiMaxAutomationMode === "plan" ? (["plan", ...MAX_MODES] as MaxAiAutomationMode[]) : MAX_MODES).map((mode) => (
                  // Tighten-only: a ceiling above the platform's would have no effect.
                  <option key={mode} value={mode} disabled={MAX_MODE_RANK[mode] > MAX_MODE_RANK[platform.aiMaxAutomationMode]}>
                    {ceilingLabel(mode)}
                  </option>
                ))}
              </select>
              <span className="block text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.tightenOnly")}</span>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsClient.field.ai.fullAutoAllowCritical.label")}</span>
              <select
                className={UI_INPUT}
                value={draft.aiFullAutoAllowCritical}
                disabled={ceilingLocked}
                onChange={(event) => setDraft({ ...draft, aiFullAutoAllowCritical: event.target.value as "" | "false" })}
              >
                <option value="">{t("settingsPage.approvalOverrides.inheritWithValue", { value: optionLabel(String(platform.aiFullAutoAllowCritical)) })}</option>
                <option value="false">{t("settingsPage.approvalOverrides.neverAllowCritical")}</option>
              </select>
              <span className="block text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.criticalNeverRelaxed")}</span>
            </label>
          </div>
          {ceilingLocked ? <p className="text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.ceilingLocked")}</p> : null}

          <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.descriptionLabel")}</span>
              <input
                className={UI_INPUT}
                value={draft.description}
                maxLength={200}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
              />
              {t("settingsPage.approvalOverrides.enabled")}
            </label>
          </div>

          {relaxed.length > 0 ? (
            <Notice tone="warning" title={t("settingsPage.approvalOverrides.relaxTitle")}>
              {t("settingsPage.approvalOverrides.relaxBody", { fields: relaxed.map((field) => t(`settingsPage.approvalOverrides.field.${field}`)).join(t("common.listSeparator")) })}
            </Notice>
          ) : null}
          {formError ? <Notice tone="danger">{formError}</Notice> : null}

          <div className="flex flex-wrap justify-end gap-2">
            <ActionButton size="sm" variant="ghost" onClick={requestCancel} disabled={saving}>
              {t("common.cancel")}
            </ActionButton>
            <ActionButton size="sm" variant="primary" type="submit" loading={saving} disabled={Boolean(conflictRuleId)}>
              {t(draft.id ? "settingsPage.approvalOverrides.saveEdit" : "settingsPage.approvalOverrides.saveNew")}
            </ActionButton>
          </div>
        </form>
      ) : null}
      <ConfirmDialog
        open={confirmDiscard}
        title={t("settingsPage.approvalOverrides.discardTitle")}
        description={t("settingsPage.approvalOverrides.discardBody")}
        cancelLabel={t("settingsPage.approvalOverrides.keepEditing")}
        confirmLabel={t("settingsPage.approvalOverrides.discardConfirm")}
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={closeDraft}
      />

      {data ? (
        data.overrides.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.empty")}</p>
        ) : (
          <ul className="space-y-2" aria-label={t("settingsPage.approvalOverrides.listAria")}>
            {data.overrides.map((row) => (
              <li key={row.id} data-override={row.scopeKey} className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-[var(--text-primary)]">{scopeLabel(row)}</span>
                  {!row.enabled ? <Badge tone="neutral">{t("settingsPage.approvalOverrides.disabled")}</Badge> : null}
                  {row.teamDeleted ? <Badge tone="warning">{t("settingsPage.approvalOverrides.customerDeleted")}</Badge> : null}
                  {row.relaxes.length > 0 ? (
                    <Badge tone="warning">
                      <AlertTriangle size={11} aria-hidden />
                      {t("settingsPage.approvalOverrides.relaxesCount", { count: row.relaxes.length })}
                    </Badge>
                  ) : null}
                  <span className="ml-auto flex flex-wrap gap-2">
                    <ActionButton size="xs" variant="ghost" icon={<Pencil size={12} aria-hidden />} onClick={() => startEdit(row)} disabled={Boolean(draft)}>
                      {t("settingsPage.approvalOverrides.edit")}
                    </ActionButton>
                    {confirmDeleteId === row.id ? (
                      <>
                        <ActionButton size="xs" variant="danger-solid" loading={deletingId === row.id} onClick={() => void remove(row)}>
                          {t("settingsPage.approvalOverrides.confirmDelete")}
                        </ActionButton>
                        <ActionButton size="xs" variant="ghost" onClick={() => setConfirmDeleteId(null)}>
                          {t("common.cancel")}
                        </ActionButton>
                      </>
                    ) : (
                      <ActionButton size="xs" variant="danger" icon={<Trash2 size={12} aria-hidden />} onClick={() => setConfirmDeleteId(row.id)}>
                        {t("settingsPage.approvalOverrides.delete")}
                      </ActionButton>
                    )}
                  </span>
                </div>
                {row.description ? <p className="mt-1 text-[var(--text-secondary)]">{row.description}</p> : null}
                <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2">
                  {(["commandApprovalPolicy", "aiCommandApprovalPolicy", "deployApprovalPolicy", "aiMaxAutomationMode", "aiFullAutoAllowCritical"] as const).map((field) => (
                    <div key={field} data-field={field} className="flex flex-wrap gap-1">
                      <dt className="text-[var(--text-muted)]">{t(`settingsPage.approvalOverrides.field.${field}`)}{t("common.colon")}</dt>
                      <dd className={cn(row[field] === null ? "text-[var(--text-muted)]" : "text-[var(--text-primary)]", row.relaxes.includes(field) && "text-[var(--warning)]")}>
                        {fieldValue(row[field], field)}
                      </dd>
                    </div>
                  ))}
                </dl>
              </li>
            ))}
          </ul>
        )
      ) : null}

      <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
        <h3 className="ui-title-caption">{t("settingsPage.approvalOverrides.preview.title")}</h3>
        <p className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.description")}</p>
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            // Enter in the search field picks the first match; the button runs the preview.
            if (previewQuery.trim() && previewMatches[0]) addPreviewServer(previewMatches[0].id);
            else void runPreview();
          }}
        >
          <div className="flex flex-wrap gap-2">
            <input
              type="search"
              className={cn(UI_INPUT, "min-w-0 flex-1")}
              aria-label={t("settingsPage.approvalOverrides.preview.serverSearchAria")}
              aria-controls={`${formId}-preview-matches`}
              placeholder={t("settingsPage.approvalOverrides.preview.serverSearch")}
              value={previewQuery}
              disabled={previewSelection.length >= PREVIEW_SERVER_LIMIT}
              onChange={(event) => setPreviewQuery(event.target.value)}
            />
            <ActionButton size="sm" variant="secondary" onClick={() => void runPreview()} loading={previewing}>
              {t("settingsPage.approvalOverrides.preview.run")}
            </ActionButton>
          </div>
          {previewQuery.trim() ? (
            <ul id={`${formId}-preview-matches`} aria-label={t("settingsPage.approvalOverrides.preview.matchesAria")} className="max-h-56 space-y-1 overflow-y-auto" data-testid="policy-preview-matches">
              {previewMatches.length === 0 ? (
                <li className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.noMatches")}</li>
              ) : previewMatches.map((server) => (
                <li key={server.id}>
                  <ActionButton size="xs" variant="ghost" block className="justify-start text-left" data-preview-option={server.id} onClick={() => addPreviewServer(server.id)}>
                    <span className="font-medium text-[var(--text-primary)]">{server.name}</span>
                    <span className="text-[var(--text-muted)]">{server.host}</span>
                    {server.teamName ? <span className="text-[var(--text-secondary)]">{server.teamName}</span> : null}
                    {server.policyTags.length > 0 ? <span className="font-mono text-[var(--text-muted)]">{server.policyTags.join(t("common.listSeparator"))}</span> : null}
                  </ActionButton>
                </li>
              ))}
            </ul>
          ) : null}
          {previewSelection.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="policy-preview-selection">
              <span className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.selected", { count: previewSelection.length })}</span>
              {previewSelection.map((serverId) => {
                const server = serversById.get(serverId);
                const name = server?.name ?? serverId;
                return (
                  <Badge key={serverId} tone="neutral" data-preview-selected={serverId}>
                    {name}
                    {server?.teamName ? <span className="text-[var(--text-muted)]">{server.teamName}</span> : null}
                    <button type="button" className="ml-1 inline-flex items-center" aria-label={t("settingsPage.approvalOverrides.preview.removeServer", { name })} onClick={() => removePreviewServer(serverId)}>
                      <X size={12} aria-hidden />
                    </button>
                  </Badge>
                );
              })}
              <ActionButton size="xs" variant="ghost" onClick={() => setPreviewSelection([])}>
                {t("settingsPage.approvalOverrides.preview.clearSelection")}
              </ActionButton>
            </div>
          ) : null}
          {previewSelection.length >= PREVIEW_SERVER_LIMIT ? (
            <p className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.limitReached", { max: PREVIEW_SERVER_LIMIT })}</p>
          ) : null}
        </form>
        {previewError ? <Notice tone="danger">{previewError}</Notice> : null}
        {preview ? (
          <div data-policy-preview="" className="space-y-2 text-xs">
            <div className="flex flex-wrap gap-1.5">
              {preview.overridden ? <Badge tone="accent">{t("settingsPage.approvalOverrides.preview.overridden")}</Badge> : <Badge tone="neutral">{t("settingsPage.approvalOverrides.preview.platformOnly")}</Badge>}
              {preview.degraded ? <Badge tone="danger">{t("settingsPage.approvalOverrides.preview.degraded")}</Badge> : null}
            </div>
            <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
              {APPROVAL_FIELDS.map(({ field }) => (
                <div key={field} className="flex flex-wrap gap-1">
                  <dt className="text-[var(--text-muted)]">{t(`settingsPage.approvalOverrides.field.${field}`)}{t("common.colon")}</dt>
                  <dd data-effective={field} className="text-[var(--text-primary)]">{optionLabel(concretePlatformValue(preview.policies, field))}</dd>
                </div>
              ))}
              <div className="flex flex-wrap gap-1">
                <dt className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.field.aiMaxAutomationMode")}{t("common.colon")}</dt>
                <dd data-effective="aiMaxAutomationMode" className="text-[var(--text-primary)]">{ceilingLabel(preview.policies.aiMaxAutomationMode)}</dd>
              </div>
              <div className="flex flex-wrap gap-1">
                <dt className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.field.aiFullAutoAllowCritical")}{t("common.colon")}</dt>
                <dd data-effective="aiFullAutoAllowCritical" className="text-[var(--text-primary)]">{optionLabel(String(preview.policies.aiFullAutoAllowCritical))}</dd>
              </div>
            </dl>
            {preview.servers.length > 0 ? (
              <ul className="space-y-1">
                {preview.servers.map((server) => {
                  const target = preview.perTarget.find((entry) => entry.serverId === server.id);
                  const rules = preview.matchedRules.filter((rule) => target?.ruleIds.includes(rule.id));
                  return (
                    <li key={server.id} data-preview-server={server.id} className="text-[var(--text-secondary)]">
                      <span className="font-medium text-[var(--text-primary)]">{server.name}</span>
                      {server.teamName ? <span> · {server.teamName}</span> : null}
                      {server.policyTags.length > 0 ? <span className="font-mono"> · {server.policyTags.join(", ")}</span> : null}
                      <span> · {rules.length > 0 ? rules.map((rule) => rule.scopeKey).join(t("common.listSeparator")) : t("settingsPage.approvalOverrides.preview.noRules")}</span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.noServers")}</p>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
