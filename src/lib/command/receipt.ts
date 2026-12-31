const SETTLED = new Set(["COMPLETED", "FAILED", "CANCELLED", "REJECTED"]);

export function commandFinished(status: string) {
  return SETTLED.has(status);
}

/** Receipt fields shared by REST, MCP and web chat. Command text, output and targets have separate disclosure checks. */
export function commandReceipt(command: { id: string; status: string; riskLevel: string | null; replayed?: boolean }) {
  return {
    id: command.id,
    status: command.status,
    waitingForApproval: command.status === "PENDING_APPROVAL",
    finished: commandFinished(command.status),
    riskLevel: command.riskLevel,
    ...(command.replayed && { replayed: true }),
  };
}
