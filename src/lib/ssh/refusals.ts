import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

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
