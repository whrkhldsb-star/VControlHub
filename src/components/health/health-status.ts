/** The states of a health check or a server, as both health pages name and colour them. */

export const statusToneClasses: Record<string, { bg: string; text: string; dot: string }> = {
  healthy: {
    bg: "border-[var(--success-border)] bg-[var(--success-bg)]",
    text: "text-[var(--success)]",
    dot: "bg-[var(--success)]",
  },
  warning: {
    bg: "border-[var(--warning-border)] bg-[var(--warning-bg)]",
    text: "text-[var(--warning)]",
    dot: "bg-[var(--warning)]",
  },
  critical: {
    bg: "border-[var(--danger-border)] bg-[var(--danger-bg)]",
    text: "text-[var(--danger)]",
    dot: "bg-[var(--danger)]",
  },
  offline: {
    bg: "border-[var(--border)] bg-[var(--surface)]",
    text: "text-[var(--text-secondary)]",
    dot: "bg-[var(--surface)]",
  },
  unknown: {
    bg: "border-[var(--border)] bg-[var(--surface)]",
    text: "text-[var(--text-secondary)]",
    dot: "bg-[var(--surface)]",
  },
};

export const unknownTone = statusToneClasses.unknown!;

export type HealthStatusKey = keyof typeof statusToneClasses;

export function statusLabelKey(status: string): `healthPage.status.${HealthStatusKey}` {
  return `healthPage.status.${status in statusToneClasses ? (status as HealthStatusKey) : "unknown"}`;
}

/** Maps a health status to the shared StatusBadge tone (offline/unknown/other → neutral). */
export function healthStatusBadgeTone(status: string): "success" | "warning" | "danger" | "neutral" {
  switch (status) {
    case "healthy":
      return "success";
    case "warning":
      return "warning";
    case "critical":
      return "danger";
    default:
      return "neutral";
  }
}
