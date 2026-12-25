import { AppError, BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

/**
 * Every channel of the server's SSH connection stayed in use until this operation's deadline: it has not started.
 * A 409 "busy, try again", as for a lock; not a ConflictError, which callers read as a duplicate.
 */
export class SshChannelsBusyError extends AppError {
  constructor() {
    super({ code: "CONFLICT", status: 409, message: t("backend.concurrency.lockBusy") });
    this.name = "SshChannelsBusyError";
  }
}

/** Nothing connects to a server whose SSH host key nobody confirmed yet. */
export class HostKeyNotPinnedError extends BusinessError {
  constructor() {
    super(t("backend.ssh.hostKeyNotPinned"));
  }
}

/** The server is managed by its Agent, which does not answer, and no SSH login is stored to fall back on. */
export class AgentOfflineError extends BusinessError {
  constructor() {
    super(t("backend.server.agentOfflineNoFallback"));
  }
}
