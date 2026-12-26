"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { getBackupTypeLabel } from "@/lib/i18n/domain-labels";

type Props = {
  completedBackups: Array<{ id: string; type: string; filePath: string; label?: string }>;
  nextCursor?: string | null;
  canCreate: boolean;
};

function useMigrationWizard({ completedBackups: first, nextCursor, canCreate }: Props) {
  const router = useRouter();
  const { t } = useI18n();
  type Page = { backups: Props["completedBackups"]; nextCursor: string | null };
  const [more, setMore] = useState<(Page & { first: Props["completedBackups"] }) | null>(null);
  const current = more?.first === first ? more : null;
  const completedBackups = current?.backups ?? first;
  const after = current ? current.nextCursor : nextCursor;
  const [selection, setBackupId] = useState(completedBackups[0]?.id ?? "");
  const backupId = completedBackups.some(backup => backup.id === selection) ? selection : "";
  const [packageRef, setPackageRef] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastExport, setLastExport] = useState<{
    packageId: string;
    packageRelativeDir: string;
    tarballRelativePath: string | null;
  } | null>(null);
  const [packages, setPackages] = useState<
    Array<{
      packageId: string;
      relativeDir: string;
      type: string | null;
      fileSize: number | null;
      hasTarball: boolean;
    }>
  >([]);

  const run = useCallback(
    async (action: "export" | "validate" | "import" | "list") => {
      if (!canCreate && action !== "list") return;
      setBusy(action);
      setError(null);
      setMessage(null);
      try {
        if (action === "list") {
          const data = await api.post<{ packages: typeof packages }>("/api/backups/migration", { action: "list" });
          setPackages(data.packages ?? []);
          setMessage(t("backupsPage.migration.listOk", { count: data.packages?.length ?? 0 }));
          return;
        }
        if (action === "export") {
          if (!backupId) throw new Error(t("backupsPage.migration.needBackup"));
          const data = await api.post<{
            packageId: string;
            packageRelativeDir: string;
            tarballRelativePath: string | null;
          }>("/api/backups/migration", { action: "export", backupId, note: note || undefined });
          setLastExport({
            packageId: data.packageId,
            packageRelativeDir: data.packageRelativeDir,
            tarballRelativePath: data.tarballRelativePath,
          });
          setPackageRef(data.packageRelativeDir);
          setMessage(
            t("backupsPage.migration.exportOk", { packageId: data.packageId, path: data.packageRelativeDir }),
          );
          return;
        }
        if (!packageRef.trim()) throw new Error(t("backupsPage.migration.needPackage"));
        if (action === "validate") {
          const data = await api.post<{
            ok: boolean;
            packageId?: string;
            issues?: string[];
            type?: string;
          }>("/api/backups/migration", { action: "validate", packageRef: packageRef.trim() });
          if (!data.ok) {
            throw new Error(
              (data.issues && data.issues.length > 0
                ? data.issues.join(t("common.sentenceSeparator"))
                : t("backupsPage.migration.validateFail")) as string,
            );
          }
          setMessage(
            t("backupsPage.migration.validateOk", { packageId: data.packageId ?? "", type: data.type ?? "" }),
          );
          return;
        }
        const data = await api.post<{
          backupId: string;
          packageId: string;
          type: string;
          filePath: string;
        }>("/api/backups/migration", {
          action: "import",
          packageRef: packageRef.trim(),
          note: note || undefined,
        });
        setMessage(
          t("backupsPage.migration.importOk", { backupId: data.backupId, type: data.type, path: data.filePath }),
        );
        // Parent BackupsPage is an RSC list — refresh so the new imported record appears.
        router.refresh();
      } catch (cause) {
        setError(getErrorMessage(cause, t("backupsPage.migration.error")));
      } finally {
        setBusy(null);
      }
    },
    [backupId, canCreate, note, packageRef, router, t],
  );

  async function loadMore() {
    if (!after || busy) return;
    setBusy("more");
    setError(null);
    try {
      const page = await api.get<Page>(`/api/backups?view=completed&after=${encodeURIComponent(after)}`);
      const unique = new Map([...completedBackups, ...page.backups].map(row => [row.id, row]));
      setMore({ first, backups: [...unique.values()], nextCursor: page.nextCursor });
    } catch (cause) {
      setError(getErrorMessage(cause, t("backupsPage.migration.error")));
    } finally {
      setBusy(null);
    }
  }

  return {
    backupId, setBackupId, completedBackups, after, loadMore, busy, note, setNote, run, lastExport,
    packageRef, setPackageRef, packages, message, error,
  };
}

export function MigrationWizardPanel(props: Props) {
  const { t } = useI18n();
  const {
    backupId, setBackupId, completedBackups, after, loadMore, busy, note, setNote, run, lastExport,
    packageRef, setPackageRef, packages, message, error,
  } = useMigrationWizard(props);
  if (!props.canCreate) {
    return (
      <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.migration.noPermission")}</p>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
        {t("backupsPage.migration.help")}
      </p>

      <div className="grid gap-4 md:grid-cols-2">
        <div data-inset className="space-y-3 p-3">
          <h3 className="ui-title-group">
            {t("backupsPage.migration.exportTitle")}
          </h3>
          <label className="ui-label block">
            {t("backupsPage.migration.selectBackup")}
            <select
              value={backupId}
              onChange={(e) => setBackupId(e.target.value)}
              className={`${UI_INPUT} mt-1`}
            >
              {!backupId && (
                <option value="" disabled>
                  {t(completedBackups.length ? "backupsPage.migration.needBackup" : "backupsPage.migration.noCompleted")}
                </option>
              )}
              {completedBackups.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.label ?? `${getBackupTypeLabel(t, b.type)} · ${b.filePath} · ${b.id.slice(0, 8)}`}
                </option>
              ))}
            </select>
          </label>
          {after && <ActionButton size="sm" variant="secondary" disabled={Boolean(busy)} onClick={loadMore}>{t("common.loadMore")}</ActionButton>}
          <label className="ui-label block">
            {t("backupsPage.migration.note")}
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={`${UI_INPUT} mt-1`}
              placeholder={t("backupsPage.migration.notePlaceholder")}
            />
          </label>
          <ActionButton variant="outline"
            disabled={!backupId || busy !== null}
            onClick={() => void run("export")}>
            {busy === "export" ? t("backupsPage.migration.working") : t("backupsPage.migration.export")}
          </ActionButton>
          {lastExport && (
            <p className="text-xs text-[var(--text-secondary)]">
              {t("backupsPage.migration.exportHint", { dir: lastExport.packageRelativeDir, tar: lastExport.tarballRelativePath ?? "" })}
            </p>
          )}
        </div>

        <div data-inset className="space-y-3 p-3">
          <h3 className="ui-title-group">
            {t("backupsPage.migration.importTitle")}
          </h3>
          <label className="ui-label block">
            {t("backupsPage.migration.packageRef")}
            <input
              value={packageRef}
              onChange={(e) => setPackageRef(e.target.value)}
              className={`${UI_INPUT} mt-1 font-mono text-xs`}
              placeholder="migration-packages/mig-..."
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <ActionButton variant="secondary"
              disabled={!packageRef.trim() || busy !== null}
              onClick={() => void run("validate")}>
              {busy === "validate" ? t("backupsPage.migration.working") : t("backupsPage.migration.validate")}
            </ActionButton>
            <ActionButton variant="success"
              disabled={!packageRef.trim() || busy !== null}
              onClick={() => void run("import")}>
              {busy === "import" ? t("backupsPage.migration.working") : t("backupsPage.migration.import")}
            </ActionButton>
            <ActionButton variant="ghost"
              disabled={busy !== null}
              onClick={() => void run("list")}>
              {busy === "list" ? t("backupsPage.migration.working") : t("backupsPage.migration.list")}
            </ActionButton>
          </div>
          {packages.length > 0 && (
            <ul className="max-h-40 space-y-1 overflow-auto text-xs text-[var(--text-secondary)]">
              {packages.map((pkg) => (
                <li key={pkg.packageId}>
                  <button
                    type="button"
                    className="text-left underline-offset-2 hover:underline"
                    onClick={() => setPackageRef(pkg.relativeDir)}
                  >
                    {pkg.packageId}
                    {pkg.type ? ` · ${getBackupTypeLabel(t, pkg.type)}` : ""}
                    {pkg.hasTarball ? " · tar.gz" : ""}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {message && <p className="text-xs text-[var(--success)]">{message}</p>}
      {error && <p className="text-xs text-[var(--danger)]">{error}</p>}
      <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.migration.restoreNote")}</p>
    </div>
  );
}
