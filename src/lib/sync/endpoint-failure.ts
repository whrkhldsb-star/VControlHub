import { AppError, BusinessError } from "@/lib/errors";
import { isAbortError } from "@/lib/errors/adapters";
import { t } from "@/lib/i18n/service-translations";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { sshFailureKind } from "@/lib/ssh/host-key-error";
import { AgentOfflineError, HostKeyNotPinnedError } from "@/lib/ssh/refusals";
import { remoteDetail } from "./remote-result";

export type SyncEndpoint = "source" | "target";

/** One end of a run as a person knows it: the job's side, the server's name and the directory there. */
export type SyncEndpointLabel = { side: SyncEndpoint; server: string; directory: string };

export type SyncEndpointReason = "directoryMissing" | "directoryUnreadable" | "sourceEmpty" | "systemDirectory"
  | "missingCommand" | "agentOffline" | "unreachable" | "timeout" | "authentication" | "hostKey" | "checkFailed";

type RemoteResult = { stdout: string; stderr: string; exitCode: number };

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * A run that cannot start because of something on one of its servers: a person can act on it, so the API
 * answers 422 with the sentence. The run's record keeps the sentence as a structured message (`stored`),
 * which the sync page says again in its reader's language, and in English (`english`) where text is shown
 * as stored.
 */
export class SyncEndpointError extends BusinessError {
  readonly stored: string;
  readonly english: string;

  constructor(endpoint: SyncEndpointLabel, reason: SyncEndpointReason, extra: { command?: string; detail?: string } = {}) {
    const code = `backend.stored.sync.${reason}.${endpoint.side}`;
    const params = {
      server: clip(endpoint.server, 120), directory: clip(endpoint.directory, 300),
      command: clip(extra.command ?? "", 40), detail: clip(extra.detail ?? "", 300),
    };
    super(t(code, params), { side: endpoint.side, reason });
    this.name = "SyncEndpointError";
    this.stored = encodeStructuredMessage({ code, params });
    this.english = t(code, "en", params);
  }
}

/** A command a shell could not find: "sh: 1: realpath: not found", "bash: rsync: command not found". */
function missingCommand(detail: string): string | null {
  return /(?:^|\s)([\w.+-]+): (?:command )?not found/m.exec(detail)?.[1] ?? null;
}

/** Why a step on a server failed, read from the connection error, or from the command's exit status and output. */
export function remoteFailure(endpoint: SyncEndpointLabel, failure: { exitCode?: number; detail: string }, command?: string) {
  const kind = sshFailureKind(failure.detail);
  if (kind) return new SyncEndpointError(endpoint, kind === "host_key" ? "hostKey" : kind, { detail: failure.detail });
  const missing = missingCommand(failure.detail);
  if (failure.exitCode === 127 || missing) {
    return new SyncEndpointError(endpoint, "missingCommand", { command: missing ?? command ?? "sh", detail: failure.detail });
  }
  return new SyncEndpointError(endpoint, "checkFailed", { detail: failure.detail || `exit ${failure.exitCode ?? "?"}` });
}

/**
 * Run one step of a run's preparation at `endpoint`. A refused, lost or timed-out connection becomes a
 * {@link SyncEndpointError} naming the side, the server and the directory, and so does a server that is not
 * connected to at all (its Agent is away, its host key unconfirmed); any other typed error and a stop request
 * pass through unchanged.
 */
export async function atSyncEndpoint<T>(endpoint: SyncEndpointLabel, operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof AgentOfflineError) throw new SyncEndpointError(endpoint, "agentOffline");
    if (error instanceof HostKeyNotPinnedError) throw new SyncEndpointError(endpoint, "hostKey");
    if (!(error instanceof Error) || error instanceof AppError || isAbortError(error)) throw error;
    throw remoteFailure(endpoint, { detail: error.message });
  }
}

/** {@link atSyncEndpoint} for a remote command, which must also exit 0 (`command` names what it needs to exist there). */
export async function remoteStep(endpoint: SyncEndpointLabel, operation: Promise<RemoteResult>, command?: string): Promise<RemoteResult> {
  const result = await atSyncEndpoint(endpoint, operation);
  if (result.exitCode !== 0) throw remoteFailure(endpoint, { exitCode: result.exitCode, detail: remoteDetail(result) }, command);
  return result;
}
