"use client";

import { useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { SegmentedControl } from "@/components/ui-primitives";
import { ActionButton } from "@/components/action-button";
import { UI_INPUT, UI_LABEL } from "@/lib/ui/classes";
import type { SshKeyOption } from "./use-server-form";

export function ConnectionTypeFields({
  sshKeys,
  importedKeyId,
  onImportKey,
  onAuthChange,
}: {
  importedKeyId?: string;
  onImportKey: () => void;
  onAuthChange: () => void;
  sshKeys: SshKeyOption[];
}) {
  const { t } = useI18n();
  const [connectionType, setConnectionType] = useState<"SSH_KEY" | "PASSWORD">(
    sshKeys.length ? "SSH_KEY" : "PASSWORD",
  );
  const [missingPassword, setMissingPassword] = useState(false);
  return (
    <section data-tile className="space-y-4 p-4">
      <div className="space-y-1.5">
        <span className={UI_LABEL}>{t("serversPage.create.connectionType")}</span>
        <SegmentedControl
          block
          ariaLabel={t("serversPage.create.connectionType")}
          value={connectionType}
          onChange={(next) => {
            if (next === connectionType) return;
            setConnectionType(next);
            setMissingPassword(false);
            onAuthChange();
          }}
          options={[
            { value: "SSH_KEY", label: t("serversPage.create.sshKey") },
            { value: "PASSWORD", label: t("serversPage.create.password") },
          ]}
        />
        <input
          type="hidden"
          name="connectionType"
          value={connectionType}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor="serverUsername">{t("serversPage.create.username")}</label>
          <input id="serverUsername" name="username" type="text" defaultValue="root" placeholder="root" className={UI_INPUT} />
        </div>
        {connectionType === "SSH_KEY" ? (
          <div className="space-y-1.5">
            <label
              className="ui-label"
              htmlFor="sshKeyId"
            >
              {t("serversPage.create.sshKey")}
            </label>
            <select
              key={importedKeyId}
              defaultValue={importedKeyId}
              id="sshKeyId"
              name="sshKeyId"
              required
              className={UI_INPUT}
            >
              <option value="">{t("serversPage.create.selectKey")}</option>
              {sshKeys.map((key) => (
                <option key={key.id} value={key.id}>
                  {key.name} · {key.fingerprint}
                </option>
              ))}
            </select>
            {!sshKeys.length && <ActionButton type="button" size="sm" variant="secondary" onClick={onImportKey}>
              {t("serversPage.create.addFirstKey")}
            </ActionButton>}
          </div>
        ) : (
          <div className="space-y-1.5">
            <label
              className="ui-label"
              htmlFor="serverPassword"
            >
              {t("serversPage.create.password")}
            </label>
            <span aria-hidden="true" className="ml-1 text-[var(--danger)]">*</span>
            <input
              key="password-secret"
              id="serverPassword"
              name="password"
              type="password"
              required
              aria-invalid={missingPassword || undefined}
              aria-describedby="serverPasswordHint"
              onInvalid={(event) => {
                event.preventDefault();
                setMissingPassword(true);
                event.currentTarget.focus();
              }}
              onInput={() => setMissingPassword(false)}
              defaultValue=""
              autoComplete="new-password"
              placeholder={t("serversPage.create.passwordPlaceholder")}
              className={UI_INPUT}
            />
            <p id="serverPasswordHint" role={missingPassword ? "alert" : undefined}
              className={missingPassword ? "text-xs text-[var(--danger)]" : "text-xs text-[var(--text-muted)]"}>
              {t("serversPage.create.passwordHint")}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
