import { useCallback, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { isSensitiveKey, MASKED_VALUE } from "@/lib/settings/field-predicates";
import { SETTINGS_SCHEMA, getSectionSaveKeys, type FieldDef, type SectionDef } from "./field-schema";
import { getPendingChanges, type PendingChange } from "./settings-save-confirm";
import { turnstileProbeRequired } from "./settings-section-extras";
import { getErrorMessage } from "@/lib/http/error-message";
import { useToast } from "@/components/toast-provider";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { announceNavigationChange } from "@/components/navigation-visibility";

export const TURNSTILE_KEYS = new Set(["security.turnstileSiteKey", "security.turnstileSecretKey"]);

function useSettingsDraft(initialSettings: Record<string, string>) {
  const { t } = useI18n();
  const [settings, setSettings] = useState(initialSettings);
  // Baseline for pending-diff / high-risk blur. Props alone stay frozen for the
  // SPA lifetime after the first paint; without a local baseline update, a
  // successful save still looks dirty and re-triggers high-risk confirm.
  const [baselineSettings, setBaselineSettings] = useState(initialSettings);
  const pendingChanges = useMemo(
    () => getPendingChanges(SETTINGS_SCHEMA, settings, baselineSettings),
    [settings, baselineSettings],
  );
  // Unsaved sections: a link, Back, a reload or a customer switch asks before they are thrown away.
  const { discardDialog } = useUnsavedChangesGuard({
    dirty: pendingChanges.length > 0,
    copy: {
      title: t("settingsClient.unsavedLeaveTitle"),
      description: t("settingsClient.unsavedLeaveDescription", { count: pendingChanges.length }),
      stay: t("settingsClient.stayOnPage"),
      discard: t("settingsClient.discardAndLeave"),
    },
  });

  // When the user blurs a high-risk field with an unsaved
  // change, show an inline warning under that field until either the
  // value is reverted or the section is saved.
  const [blurredHighRiskKeys, setBlurredHighRiskKeys] = useState<Set<string>>(
    () => new Set(),
  );

  // Track which high-risk fields the user has blurred with
  // a pending edit. Only fires when level==='high' and the value
  // diverges from the initial snapshot.
  const handleHighRiskBlur = useCallback(
    (field: FieldDef, currentValue: string) => {
      if (field.riskLevel !== "high") return;
      const initialValue = baselineSettings[field.key] ?? "";
      if (currentValue === initialValue) return;
      setBlurredHighRiskKeys((prev) => {
        if (prev.has(field.key)) return prev;
        const next = new Set(prev);
        next.add(field.key);
        return next;
      });
    },
    [baselineSettings],
  );

  // Clear the warning as soon as the user types again — they
  // may be reverting or starting a new edit; re-warn on the next blur.
  const clearHighRiskBlur = useCallback((field: FieldDef) => {
    setBlurredHighRiskKeys((prev) => {
      if (!prev.has(field.key)) return prev;
      const next = new Set(prev);
      next.delete(field.key);
      return next;
    });
  }, []);

  const commitFields = useCallback((payload: Record<string, string>) => {
    // Advance the dirty baseline so pending badges / high-risk confirm
    // and blur warnings no longer treat the just-saved values as edits.
    // A saved secret is shown masked from now on, like after a reload:
    // non-empty becomes the "***" sentinel, a cleared one stays empty.
    const saved = Object.fromEntries(
      Object.entries(payload).map(([k, v]) => [k, isSensitiveKey(k) && v !== "" ? MASKED_VALUE : v]),
    );
    setBaselineSettings((prev) => ({ ...prev, ...saved }));
    setSettings((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(saved)) {
        // Only a secret still holding what was sent; later edits stay.
        if (isSensitiveKey(k) && prev[k] === payload[k]) next[k] = v;
      }
      return next;
    });
    setBlurredHighRiskKeys((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(prev);
      for (const k of Object.keys(saved)) next.delete(k);
      return next;
    });
  }, []);

  return {
    settings, setSettings, baselineSettings, commitFields, discardDialog, pendingCount: pendingChanges.length,
    blurredHighRiskKeys, handleHighRiskBlur, clearHighRiskBlur,
  };
}

export function useSettingsEditor(initialSettings: Record<string, string>) {
  const { setSettings, commitFields, ...draft } = useSettingsDraft(initialSettings);
  const { settings, baselineSettings } = draft;
  const { t } = useI18n();
  const router = useRouter();
  const { addToast } = useToast();
  // Which section is being saved: its button says so, and the others wait.
  const [savingSectionId, setSavingSectionId] = useState<string | null>(null);
  // What the last save of a section was refused for. It is shown in that section, by its Save button and
  // under the fields that are wrong: one notice above the whole list was off screen for every section but
  // the first, and pressing Save there changed nothing the user could see.
  const [failure, setFailure] = useState<{
    sectionId: string;
    /** The server's sentence; absent when the fields were refused before anything was sent. */
    message?: string;
    fields: Record<string, string>;
  } | null>(null);
  // Second-confirm modal state for saving high-risk fields
  const [highRiskConfirm, setHighRiskConfirm] = useState<{
    changes: PendingChange[];
    execute: () => Promise<void>;
  } | null>(null);
  // The Turnstile widget's token for the site key being saved: a new or changed pair of keys is saved only with
  // one (the server verifies it with the secret). A token is used up by a save attempt; the widget then renews.
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileProbeRound, setTurnstileProbeRound] = useState(0);
  const needsTurnstileProbe = turnstileProbeRequired(settings, baselineSettings);

  const updateField = (key: string, value: string) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
    // A token proves the keys it was issued for; edited keys need a new one.
    if (TURNSTILE_KEYS.has(key)) setTurnstileToken(null);
    // An edited field is no longer marked; the section's notice goes with its last mark, or when it is switched off.
    setFailure((prev) => {
      if (prev && SETTINGS_SCHEMA.find((section) => section.id === prev.sectionId)?.headerSwitchKey === key) return null;
      if (!prev || !(key in prev.fields)) return prev;
      const { [key]: _corrected, ...fields } = prev.fields;
      return Object.keys(fields).length > 0 || prev.message ? { ...prev, fields } : null;
    });
  };

  async function handleSave(section: SectionDef) {
    const sectionKeys = getSectionSaveKeys(section).filter((key) => !key.startsWith("runtime.") || settings[key] !== undefined);
    const off = section.headerSwitchKey !== undefined && settings[section.headerSwitchKey] !== "true";
    const invalid: Record<string, string> = {};
    const dropped: Record<string, string> = {};
    for (const key of sectionKeys) {
      const field = section.fields.find((f) => f.key === key);
      const refused = field?.validate?.(settings[key] ?? "", settings);
      if (!field || !refused) continue;
      // Of a channel that is switched off nothing wrong is saved, and nothing is left to correct: the field goes back.
      if (off) dropped[key] = baselineSettings[key] ?? "";
      else invalid[key] = t(refused.key, { ...refused.params, label: t(field.labelKey) });
    }
    if (Object.keys(invalid).length > 0) {
      setFailure({ sectionId: section.id, fields: invalid });
      return;
    }
    const values = { ...settings, ...dropped };
    setSettings((prev) => ({ ...prev, ...dropped }));
    const keys = sectionKeys.filter((key) => (values[key] ?? "") !== (baselineSettings[key] ?? ""));
    if (keys.length === 0) return;
    // Turnstile on with keys never seen to work would refuse every sign-in: the check comes first.
    const probeToken = keys.some((key) => TURNSTILE_KEYS.has(key)) && turnstileProbeRequired(values, baselineSettings)
      ? turnstileToken
      : undefined;
    if (probeToken === null) {
      setFailure({ sectionId: section.id, message: t("settingsClient.turnstileProbe.required"), fields: {} });
      return;
    }
    // If any pending change in this section is high-risk,
    // show the confirm modal before performing the save.
    const pendingForSection = getPendingChanges(
      [section],
      values,
      baselineSettings,
    );
    const highChanges = pendingForSection.filter(
      (c) => c.riskLevel === "high",
    );
    const performSave = async () => {
      setSavingSectionId(section.id);
      setFailure(null);
      try {
        const payload: Record<string, string> = {};
        for (const k of keys) {
          payload[k] = values[k] ?? "";
        }
        try {
          await api.patch("/api/settings", probeToken ? { ...payload, turnstileProbeToken: probeToken } : payload);
        } finally {
          // Cloudflare accepts a token once: whatever the answer, the next save needs a new check.
          if (probeToken) {
            setTurnstileToken(null);
            setTurnstileProbeRound((round) => round + 1);
          }
        }
        // The effective-value panel and "last changed by" come from the
        // server render: refresh it (form state is client state and stays).
        if ("navigation.hiddenPages" in payload) announceNavigationChange();
        router.refresh();
        commitFields(payload);
        // A toast stays in view wherever the section is; some of these say when the change takes effect,
        // so they are given time to be read.
        addToast(
          "success",
          `${t("settingsClient.savedWithMessage")} — ${section.saveMessageKey ? t(section.saveMessageKey) : t("settingsClient.saveSuccess")}`,
          { duration: 8000 },
        );
      } catch (err) {
        setFailure({ sectionId: section.id, message: getErrorMessage(err, t("settingsClient.saveFailed")), fields: {} });
      } finally {
        setSavingSectionId(null);
      }
    };
    if (highChanges.length > 0) {
      setHighRiskConfirm({
        changes: highChanges,
        execute: performSave,
      });
      return;
    }
    await performSave();
  }

  return {
    ...draft, updateField, handleSave, savingSectionId, failure, highRiskConfirm, setHighRiskConfirm,
    turnstileToken, setTurnstileToken, turnstileProbeRound, needsTurnstileProbe,
  };
}
