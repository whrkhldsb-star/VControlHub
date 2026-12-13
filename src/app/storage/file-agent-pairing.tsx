"use client";

import { useRouter } from "next/navigation";
import { redirectForSession } from "@/app/account/password/redirect-for-session";
import { useId, useState, useTransition } from "react";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { thrownActionMessage } from "@/lib/http/error-message";
import {
  buildFileAgentCommands,
  buildFileAgentConfig,
  fileAgentInstance,
  isAbsoluteAgentRoot,
  type FileAgentPlatform,
} from "@/lib/storage/file-agent-setup";
import { UI_INPUT } from "@/lib/ui/classes";
import { copyText } from "@/lib/ui/clipboard";
import { useSessionGate } from "@/lib/auth/session-context";
import { api, ApiError } from "@/lib/http/api-client";
import { isRecord } from "@/lib/type-guards";

/**
 * Pair a file Agent and walk through its setup: the shared directory and
 * whether it may be written, then the finished configuration and the commands
 * that install it on the node, each with a copy button.
 */
export function FileAgentPairing({ nodeId }: { nodeId: string }) {
  const { t } = useI18n();
  const { currentTeamId } = useSessionGate();
  const router = useRouter();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [pairing, setPairing] = useState<{ hub: string; token: string } | null>(null);
  const [platform, setPlatform] = useState<FileAgentPlatform>("linux");
  const [root, setRoot] = useState("");
  const [writable, setWritable] = useState(false);
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");
  const [lostWrites, setLostWrites] = useState<{ count: number; confirmDigest: string } | null>(null);
  const [stopped, setStopped] = useState(false);
  const [pending, start] = useTransition();

  // The node id names this share's own service and configuration on the host.
  const setup = pairing ? { ...pairing, root, writable, platform, nodeId } : null;
  const rootReady = isAbsoluteAgentRoot(root, platform);
  const copy = async (what: "config" | "commands", text: string) => {
    setCopied((await copyText(text)) ? what : `${what}-failed`);
  };

  return (
    <div className="mt-3">
      <ActionButton
        variant="secondary"
        size="sm"
        aria-expanded={open}
        disabled={pending}
        onClick={() => {
          setPairing(null);
          setCopied("");
          setError("");
          setLostWrites(null);
          setStopped(false);
          setOpen(!open);
        }}
      >
        {t(open ? "storagePage.agent.close" : "storagePage.agent.pair")}
      </ActionButton>
      {open && (
        <div className="space-y-3 pt-2 text-sm">
          {setup ? (
            <>
              <Notice tone="warning" compact>{t("storagePage.agent.tokenOnce")}</Notice>
              {setup.hub.startsWith("http://") ? <Notice tone="warning" compact>{t("storagePage.agent.insecureHub")}</Notice> : null}

              <p className="font-medium text-[var(--text-primary)]">{t("storagePage.agent.stepDirectory")}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]" htmlFor={`${fieldId}-platform`}>
                  {t("storagePage.agent.platform")}
                  <select
                    id={`${fieldId}-platform`}
                    className={UI_INPUT}
                    value={platform}
                    onChange={(event) => { setPlatform(event.currentTarget.value as FileAgentPlatform); setCopied(""); }}
                  >
                    <option value="linux">Linux</option>
                    <option value="windows">Windows</option>
                  </select>
                </label>
                <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]" htmlFor={`${fieldId}-root`}>
                  {t("storagePage.agent.root")}
                  <input
                    id={`${fieldId}-root`}
                    className={UI_INPUT}
                    value={root}
                    dir="ltr"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={platform === "windows" ? "D:\\Backups" : "/srv/backups"}
                    onChange={(event) => { setRoot(event.currentTarget.value); setCopied(""); }}
                  />
                </label>
              </div>
              {root.trim() && !rootReady ? <p className="text-xs text-[var(--warning)]">{t("storagePage.agent.rootAbsolute")}</p> : null}
              <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input type="checkbox" checked={writable} onChange={(event) => { setWritable(event.currentTarget.checked); setCopied(""); }} />
                {t("storagePage.agent.writable")}
              </label>

              <p className="font-medium text-[var(--text-primary)]">{t("storagePage.agent.stepProgram")}</p>
              <p className="text-xs text-[var(--text-muted)]">{t("storagePage.agent.download")}</p>

              <p className="font-medium text-[var(--text-primary)]">{t("storagePage.agent.stepCommands")}</p>
              <p className="text-xs text-[var(--text-muted)]">{t("storagePage.agent.commandsHelp", { path: fileAgentInstance(platform, nodeId).configPath })}</p>
              <pre data-inset className="overflow-x-auto whitespace-pre p-3 text-xs" dir="ltr" data-testid="file-agent-commands">
                {buildFileAgentCommands(setup)}
              </pre>
              <div className="flex flex-wrap items-center gap-2">
                <ActionButton size="sm" disabled={!rootReady} title={rootReady ? undefined : t("storagePage.agent.rootFirst")} onClick={() => void copy("commands", buildFileAgentCommands(setup))}>
                  {t("storagePage.agent.copyCommands")}
                </ActionButton>
                <ActionButton size="sm" variant="secondary" onClick={() => void copy("config", buildFileAgentConfig(setup))}>
                  {t("storagePage.agent.copyConfig")}
                </ActionButton>
                <span role="status" className="text-xs text-[var(--text-secondary)]">
                  {copied === "commands" || copied === "config" ? t("storagePage.agent.copied") : copied ? t("storagePage.agent.copyFailed") : ""}
                </span>
              </div>

              <details className="text-xs">
                <summary className="cursor-pointer text-[var(--text-secondary)]">{t("storagePage.agent.showConfig")}</summary>
                <p className="mt-2 text-[var(--text-muted)]">{t("storagePage.agent.config")}</p>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all" dir="ltr" data-testid="file-agent-config">
                  {buildFileAgentConfig(setup)}
                </pre>
              </details>
              <p className="text-xs text-[var(--text-muted)]">{t("storagePage.agent.afterStart")}</p>
            </>
          ) : (
            <>
              <p>{t("storagePage.agent.rotate")}</p>
              {lostWrites && (
                <Notice tone="warning" compact>
                  <label className="flex items-start gap-2">
                    <input type="checkbox" checked={stopped} disabled={pending} onChange={event => setStopped(event.currentTarget.checked)} />
                    {t("storagePage.agent.confirmStopped", { count: lostWrites.count })}
                  </label>
                </Notice>
              )}
              <ActionButton
                size="sm"
                loading={pending}
                disabled={!!lostWrites && !stopped}
                onClick={() =>
                  start(async () => {
                    try {
                      setError("");
                      const { token } = await api.post<{ token: string }>(
                        `/api/storage/nodes/${encodeURIComponent(nodeId)}/pair`,
                        lostWrites && stopped ? { fileAgentStopped: true, confirmDigest: lostWrites.confirmDigest } : {},
                        { expectedTeamId: currentTeamId },
                      );
                      setPairing({ hub: window.location.origin, token });
                    } catch (e) {
                      if (redirectForSession(e, router)) return;
                      setStopped(false);
                      if (e instanceof ApiError && e.code === "FILE_AGENT_LOST_WRITES" && isRecord(e.body.details)) {
                        const { count, confirmDigest } = e.body.details;
                        setLostWrites(typeof count === "number" && Number.isSafeInteger(count) && count > 0 && typeof confirmDigest === "string"
                          ? { count, confirmDigest } : null);
                      }
                      setError(thrownActionMessage(e, t, t("storagePage.list.checkFailed")) ?? "");
                    }
                  })
                }
              >
                {t("storagePage.agent.generate")}
              </ActionButton>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
