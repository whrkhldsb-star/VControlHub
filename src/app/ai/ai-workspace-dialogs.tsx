import { ConfirmDialog } from "@/components/confirm-dialog";
import { useI18n } from "@/lib/i18n/use-locale";
import type { AiCapabilities } from "./ai-automation-mode";
import { AiFullAutoDialog } from "./ai-full-auto-dialog";
import { AiRenameDialog } from "./ai-rename-dialog";
import type { useAiConfirmAction } from "./hooks/use-ai-confirm-action";
import type { AutomationModeController } from "./hooks/use-automation-mode";
import type { useConvRename } from "./hooks/use-conv-rename";

export function AiWorkspaceDialogs({
  confirm,
  pendingLeave,
  clearPendingLeave,
  streaming,
  automation,
  hasConversation,
  capabilities,
  pinnedServerNames,
  rename,
}: {
  confirm: ReturnType<typeof useAiConfirmAction>;
  pendingLeave: { run: () => void } | null;
  clearPendingLeave: () => void;
  streaming: boolean;
  automation: AutomationModeController;
  hasConversation: boolean;
  capabilities: AiCapabilities;
  pinnedServerNames: string[];
  rename: ReturnType<typeof useConvRename>;
}) {
  const { t } = useI18n();
  return (
    <>
      {confirm.copy && (
        <ConfirmDialog
          open
          title={confirm.copy.title}
          description={confirm.copy.description}
          cancelLabel={t("aiPage.cancel")}
          confirmLabel={confirm.busy ? t("aiPage.processing") : confirm.copy.confirmLabel}
          error={confirm.error}
          busy={confirm.busy}
          onCancel={confirm.close}
          onConfirm={confirm.run}
        />
      )}
      {pendingLeave ? (
        <ConfirmDialog
          open
          title={t("aiPage.leave.title")}
          description={t(streaming ? "aiPage.leave.streaming" : "aiPage.leave.running")}
          cancelLabel={t("aiPage.leave.stay")}
          confirmLabel={t("aiPage.leave.confirm")}
          onCancel={clearPendingLeave}
          onConfirm={() => {
            const { run } = pendingLeave;
            clearPendingLeave();
            run();
          }}
        />
      ) : null}
      {automation.fullAutoDialogOpen && hasConversation && capabilities.maxFullAutoTtlMinutes !== null ? (
        <AiFullAutoDialog
          open
          busy={automation.busy}
          maxTtlMinutes={capabilities.maxFullAutoTtlMinutes}
          defaultTtlMinutes={capabilities.defaultFullAutoTtlMinutes}
          allowCritical={capabilities.fullAutoAllowCritical}
          pinnedServerNames={pinnedServerNames}
          renewing={automation.effective.effective === "FULL_AUTO" && automation.effective.remainingMs !== null}
          onCancel={automation.closeFullAutoDialog}
          onConfirm={(ttl) => void automation.confirmFullAuto(ttl)}
        />
      ) : null}
      <AiRenameDialog
        open={rename.open}
        title={rename.title}
        busy={rename.busy}
        error={rename.error}
        onChangeTitle={rename.setTitle}
        onCancel={rename.close}
        onConfirm={rename.submit}
      />
    </>
  );
}
