"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { Chip, Notice } from "@/components/ui-primitives";
import { getCategories, urlTypeLabel, type ServerOption } from "./downloads-shared";

export interface DownloadFormState {
  url: string;
  serverId: string;
  targetPath: string;
  fileName: string;
  category: string;
  maxSpeedKb: string;
  batchMode: boolean;
  batchText: string;
}

export interface CreateDownloadFormProps {
  form: DownloadFormState;
  submitting: boolean;
  batchModeError: string | null;
  /** Why the last submit was not accepted (a local check or the server's refusal). */
  error?: string | null;
  servers: ServerOption[];
  selectedServerId: string;
  onFormChange: (next: DownloadFormState) => void;
  onServerChange: (serverId: string) => void;
  onSubmit: () => void;
}

/** One download or a batch of them. What is typed belongs to the page, so closing the form does not lose it. */
export function CreateDownloadForm({
  form,
  submitting,
  batchModeError,
  error,
  servers,
  selectedServerId,
  onFormChange,
  onServerChange,
  onSubmit,
}: CreateDownloadFormProps) {
  const { t } = useI18n();
  const selectedServer = servers.find((s) => s.id === selectedServerId);

  return (
    <div data-card className="mb-6 space-y-4">
      <h3 className="ui-title-section">{t("downloadsPage.form.title")}</h3>

      {/* Batch mode toggle */}
      <div className="flex items-center gap-3">
        <Chip
          selected={form.batchMode}
          onClick={() => onFormChange({ ...form, batchMode: !form.batchMode })}
        >
          {t("downloadsPage.form.batchMode")}
        </Chip>
        {form.batchMode && <span className="text-xs text-[var(--text-muted)]">{t("downloadsPage.form.batchHint")}</span>}
      </div>

      {form.batchMode ? (
        <div className="space-y-1.5">
          <label
            htmlFor="download-batch-links"
            className="ui-label"
          >
            {t("downloadsPage.form.linkLabel.batch")}
          </label>
          <textarea
            id="download-batch-links"
            value={form.batchText}
            onChange={(e) => onFormChange({ ...form, batchText: e.target.value })}
            rows={6}
            placeholder={"https://example.com/file1.zip\nhttps://example.com/file2.zip\nhttps://example.com/file3.iso"}
            className={UI_INPUT}
          />
          <p className="text-xs text-[var(--text-muted)]">
            {t("downloadsPage.form.batchNotice")}
          </p>
          {batchModeError && <p className="text-xs text-[var(--danger)]">{batchModeError}</p>}
        </div>
      ) : (
        <div className="space-y-1.5">
          <label
            htmlFor="download-url"
            className="ui-label"
          >
            {t("downloadsPage.form.linkLabel.single")}
          </label>
          <input
            id="download-url"
            // text (not type=url): magnet:? and bare paths are valid download sources
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={form.url}
            onChange={(e) => onFormChange({ ...form, url: e.target.value })}
            placeholder={t("downloadsPage.form.linkPlaceholder")}
            aria-describedby="download-url-rule"
            className={UI_INPUT}
          />
          {form.url && <p className="text-xs text-[var(--text-muted)]">{urlTypeLabel(form.url, t)}</p>}
          <p id="download-url-rule" className="text-xs text-[var(--text-muted)]">{t("downloadsPage.form.linkPortRule")}</p>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor="downloadServer">{t("downloadsPage.form.targetVps")}</label>
          <select
            id="downloadServer"
            value={form.serverId}
            onChange={(e) => onServerChange(e.target.value)}
            className={UI_INPUT}
          >
            {servers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.host ? `${s.name} (${s.host})` : s.name}
              </option>
            ))}
          </select>
          {selectedServer && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs leading-5 ${
                selectedServer.accessTransport === "direct"
                  ? "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)]"
                  : "border-[var(--warning-border)] bg-[var(--warning)]/[0.10] text-[var(--warning)]"
              }`}
            >
              <div className="font-medium">{selectedServer.accessStatusLabel}</div>
              <div className="mt-0.5 opacity-80">{selectedServer.accessDescription}</div>
            </div>
          )}
        </div>
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor="downloadTargetPath">{t("downloadsPage.form.savePath")}</label>
          <input
            id="downloadTargetPath"
            value={form.targetPath}
            onChange={(e) => onFormChange({ ...form, targetPath: e.target.value })}
            placeholder="/"
            className={UI_INPUT}
            aria-describedby={selectedServer?.nodeRelativePaths ? "downloadTargetPathHint" : undefined}
          />
          {selectedServer?.nodeRelativePaths ? (
            <p id="downloadTargetPathHint" className="text-xs text-[var(--text-muted)]">{t("downloadsPage.form.savePathRelativeHint")}</p>
          ) : null}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor="downloadFileName">{t("common.filenameOptional")}</label>
          <input
            id="downloadFileName"
            disabled={form.batchMode}
            value={form.batchMode ? "" : form.fileName}
            onChange={(e) => onFormChange({ ...form, fileName: e.target.value })}
            placeholder={t("downloadsPage.form.fileNamePlaceholder")}
            className={UI_INPUT}
          />
        </div>
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor="downloadCategory">{t("downloadsPage.form.category")}</label>
          <select
            id="downloadCategory"
            value={form.category}
            onChange={(e) => onFormChange({ ...form, category: e.target.value })}
            className={UI_INPUT}
          >
            {getCategories(t).map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor="downloadMaxSpeed">{t("downloadsPage.form.speedLimit")}</label>
          <input
            id="downloadMaxSpeed"
            value={form.maxSpeedKb}
            onChange={(e) => onFormChange({ ...form, maxSpeedKb: e.target.value })}
            type="number"
            min={0}
            step={1}
            placeholder={t("downloadsPage.form.speedLimitPlaceholder")}
            className={UI_INPUT}
          />
        </div>
      </div>

      {form.url?.startsWith("magnet:") && (
        <Notice tone="warning" compact>
          {t("downloadsPage.form.magnetNotice")}
        </Notice>
      )}

      <div
        data-tone="accent"
        data-inset className="px-4 py-3 text-xs leading-5 text-[var(--text-secondary)]"
      >
        <p className="font-medium">
          {t("downloadsPage.form.postSubmit")}
        </p>
        <p className="mt-1 text-[var(--text-primary)]/70">
          {t("downloadsPage.form.transportInfo")}
        </p>
      </div>

      {error ? <Notice tone="danger">{error}</Notice> : null}

      <div className="flex gap-3 pt-2">
        <ActionButton variant="primary"
          onClick={onSubmit}
          disabled={
            submitting
            || Boolean(batchModeError)
            || !form.serverId
            || (form.batchMode ? !form.batchText.trim() : !form.url.trim())
          }>
          {submitting ? t("downloadsPage.form.submitting") : t("downloadsPage.form.submit")}
        </ActionButton>
      </div>
    </div>
  );
}
