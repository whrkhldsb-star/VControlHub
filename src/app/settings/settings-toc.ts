/** TOC subtitle i18n keys for the unified settings page navigation. */
export const TOC_SUBTITLE_KEYS: Record<string, string> = {
	"2fa": "settingsClient.toc.twoFactor.subtitle",
	platform: "settingsClient.toc.platform.subtitle",
	password: "settingsClient.toc.password.subtitle",
	smtp: "settingsClient.toc.smtp.subtitle",
	telegram: "settingsClient.toc.telegram.subtitle",
	runtime: "settingsClient.toc.runtime.subtitle",
	dashboard: "settingsClient.toc.dashboard.subtitle",
	offsite: "settingsClient.toc.offsite.subtitle",
	aiOps: "settingsClient.toc.aiOps.subtitle",
	securityPolicy: "settingsClient.toc.securityPolicy.subtitle",
	jobs: "settingsClient.toc.jobs.subtitle",
	alerts: "settingsClient.toc.alerts.subtitle",
	storage: "settingsClient.toc.storage.subtitle",
	monitoring: "settingsClient.toc.monitoring.subtitle",
	retention: "settingsClient.toc.retention.subtitle",
	ai: "settingsClient.toc.ai.subtitle",
	"approval-overrides": "settingsPage.approvalOverrides.subtitle",
};

/** Settings sections rendered by their own component (not SETTINGS_SCHEMA), with their nav label. */
export const EXTRA_SECTION_TITLE_KEYS: Record<string, string> = {
	"approval-overrides": "settingsPage.approvalOverrides.title",
};
