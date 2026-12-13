/** The badges, origin chips and info blocks of the requests page and its cards. */
import type { ReactNode } from "react";
import Link from "next/link";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Badge, type BadgeTone } from "@/components/ui-primitives";
import { t } from "@/lib/i18n/translations";

export function getRequestStatusLabel(status: string, locale: Parameters<typeof t>[1]) {
	switch (status) {
		case "PENDING_APPROVAL":
			return t("requestsPage.status.PENDING_APPROVAL", locale);
		case "APPROVED":
			return t("requestsPage.status.APPROVED", locale);
		case "REJECTED":
			return t("requestsPage.status.REJECTED", locale);
		case "RUNNING":
			return t("requestsPage.status.RUNNING", locale);
		case "COMPLETED":
			return t("requestsPage.status.COMPLETED", locale);
		case "FAILED":
			return t("requestsPage.status.FAILED", locale);
		case "CANCELLING":
			return t("requestsPage.status.CANCELLING", locale);
		case "CANCELLED":
			return t("requestsPage.status.CANCELLED", locale);
		default:
			return status;
	}
}

export function ApprovalBadge({ status, label }: { status: string; label: string }) {
	const toneMap: Record<string, BadgeTone> = {
		PENDING_APPROVAL: "warning",
		APPROVED: "success",
		RUNNING: "accent",
		CANCELLING: "warning",
		COMPLETED: "success",
		REJECTED: "danger",
		FAILED: "danger",
		CANCELLED: "neutral",
	};
	return <Badge tone={toneMap[status] ?? "neutral"}>{label}</Badge>;
}

export function riskTone(risk: string): BadgeTone {
	switch (risk) {
		case "critical":
			return "danger";
		case "high":
			return "warning";
		case "medium":
			return "amber";
		default:
			return "success";
	}
}

/** Origins of what the assistant asked for, in chat or on its own. */
export const AI_ORIGINS = new Set<string>(["AI_CHAT", "AI_AUTOMATION"]);

/** Where a request came from, by its recorded origin: a deployment is a deployment, never "AI". */
export function OriginBadge({ origin, label }: { origin: string; label: string }) {
	const tone: StatusTone = AI_ORIGINS.has(origin)
		? "accent"
		: origin === "DEPLOYMENT" || origin === "DEPLOYMENT_ROLLBACK"
			? "info"
			: origin === "SCHEDULED_TASK" || origin === "PLAYBOOK"
				? "warning"
				: "neutral";
	return (
		<StatusBadge tone={tone} size="sm" data-origin-badge={origin}>
			{label}
		</StatusBadge>
	);
}

/** A filter chip that is a link: the filter lives in the URL, and the server renders the matching list. */
export function OriginChip({ href, selected, id, children }: { href: string; selected: boolean; id: string; children: ReactNode }) {
	return (
		<Link
			href={href}
			data-chip=""
			data-origin-chip={id}
			aria-current={selected ? "true" : undefined}
			className={selected ? "!border-[var(--accent-border)] !bg-[var(--accent-bg)] !text-[var(--accent)]" : undefined}
		>
			{children}
		</Link>
	);
}

export function InfoSection({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section data-inset className="p-4">
			<h4 className="ui-title-caption mb-3">{title}</h4>
			{children}
		</section>
	);
}

export function InfoItem({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div data-inset="" className={`px-3 py-2 ${className ?? ""}`}>
			{children}
		</div>
	);
}

