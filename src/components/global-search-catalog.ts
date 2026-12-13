/**
 * What the command palette can find without asking the server: every navigation page, with search words in both
 * languages, and the tasks people search for by what they want done.
 */
import { type Permission } from "@/lib/auth/rbac";
import { browserT as translate, type Locale } from "@/lib/i18n/browser-translations";
import { aiProvidersHref, apiTokenCreateHref, userCreateHref } from "@/lib/ui/deep-links";
import { mainNavItems, systemNavItems } from "./nav-items";

export interface SearchItem {
	/** A resource's own id (`server:…`, `playbook:…`): two playbooks may share a name and a page. */
	id?: string;
	label: string;
	href: string;
	category: string;
	/** One plain sentence saying what the page is for (`nav.desc.*`), shown under its name. */
	description?: string;
	keywords?: string[];
}

/** The kind of a resource the server found, in the page's language (the API answers with a code). */
export const REMOTE_CATEGORY_KEYS: Record<string, string> = {
	server: "search.category.server",
	playbook: "search.category.playbook",
	"quick-service": "search.category.quickService",
};

type SearchMetadata = { keywordsKey?: string };

/** Search words for every navigation page; `global-search-catalog.test.ts` fails on a page without them. */
export const searchItemMetadata: Record<string, SearchMetadata> = {
	"/dashboard": { keywordsKey: "search.keywords.root" },
	"/cost-summary": { keywordsKey: "search.keywords.costSummary" },
	"/playbooks": { keywordsKey: "search.keywords.playbooks" },
	"/ai-ops": { keywordsKey: "search.keywords.aiOps" },
	"/customers": { keywordsKey: "search.keywords.customers" },
	"/monitoring": { keywordsKey: "search.keywords.monitoring" },
	"/api-docs": { keywordsKey: "search.keywords.apiDocs" },
	"/itsm": { keywordsKey: "search.keywords.itsm" },
	"/public-status": { keywordsKey: "search.keywords.publicStatus" },
	"/servers": { keywordsKey: "search.keywords.servers" },
	"/health": { keywordsKey: "search.keywords.health" },
	"/vps-status": { keywordsKey: "search.keywords.vpsStatus" },
	"/traffic": { keywordsKey: "search.keywords.traffic" },
	"/files": { keywordsKey: "search.keywords.files" },
	"/downloads": { keywordsKey: "search.keywords.downloads" },
	"/operation-tasks": { keywordsKey: "search.keywords.operationTasks" },
	"/commands": { keywordsKey: "search.keywords.commands" },
	"/shares": { keywordsKey: "search.keywords.shares" },
	"/backups": { keywordsKey: "search.keywords.backups" },
	"/templates": { keywordsKey: "search.keywords.templates" },
	"/deployments": { keywordsKey: "search.keywords.deployments" },
	"/quick-services": { keywordsKey: "search.keywords.quickServices" },
	"/docker": { keywordsKey: "search.keywords.docker" },
	"/snippets": { keywordsKey: "search.keywords.snippets" },
	"/media": { keywordsKey: "search.keywords.media" },
	"/image-bed": { keywordsKey: "search.keywords.imageBed" },
	"/ai": { keywordsKey: "search.keywords.ai" },
	"/knowledge": { keywordsKey: "search.keywords.knowledge" },
	"/announcements": { keywordsKey: "search.keywords.announcements" },
	"/tickets": { keywordsKey: "search.keywords.tickets" },
	"/requests": { keywordsKey: "search.keywords.requests" },
	"/scheduled-tasks": { keywordsKey: "search.keywords.scheduledTasks" },
	"/alert-rules": { keywordsKey: "search.keywords.alertRules" },
	"/notifications": { keywordsKey: "search.keywords.notifications" },
	"/settings": { keywordsKey: "search.keywords.settings" },
	"/users": { keywordsKey: "search.keywords.users" },
	"/api-tokens": { keywordsKey: "search.keywords.apiTokens" },
	"/status": { keywordsKey: "search.keywords.status" },
	"/audit": { keywordsKey: "search.keywords.audit" },
};

type SearchItemDefinition = Omit<SearchItem, "label" | "category" | "description" | "keywords"> & {
	labelKey: string;
	fallbackLabel: string;
	descKey?: string;
	categoryKey: string;
	fallbackCategory: string;
	keywordsKey?: string;
	/** Extra capability for an action that shares a route with a broader page. */
	requiredPermission?: Permission;
};

export type LocalSearchItem = SearchItem & {
	requiredPermission?: Permission;
};

function categoryForHref(href: string) {
	if (href === "/status") return { key: "search.category.public", fallback: "Public page" };
	if (href === "/users" || href === "/api-tokens" || href === "/audit") return { key: "search.category.system", fallback: "System" };
	return { key: "search.category.page", fallback: "Page" };
}

const navigationSearchItems: SearchItemDefinition[] = [...mainNavItems, ...systemNavItems].map((item) => {
	const metadata = searchItemMetadata[item.href];
	const category = categoryForHref(item.href);
	return {
		labelKey: item.labelKey,
		fallbackLabel: item.fallbackLabel,
		descKey: item.descKey,
		href: item.href,
		categoryKey: category.key,
		fallbackCategory: category.fallback,
		keywordsKey: metadata?.keywordsKey,
	};
});

/** The password page returns to the security page it is reached from. */
const CHANGE_PASSWORD_HREF = `/account/password?next=${encodeURIComponent("/account/security")}`;

const searchItemDefinitions: SearchItemDefinition[] = [
	...navigationSearchItems,
	{ labelKey: "nav.ssh", fallbackLabel: "SSH terminal", href: "/servers", categoryKey: "search.category.tool", fallbackCategory: "Tool", keywordsKey: "search.keywords.ssh", requiredPermission: "server:ssh" },
	// Back to the security page after the change, where the rest of the account's sign-in settings are.
	{ labelKey: "auth.change-password", fallbackLabel: "Change password", href: CHANGE_PASSWORD_HREF, categoryKey: "search.category.action", fallbackCategory: "Action", keywordsKey: "search.keywords.changePassword" },
	{ labelKey: "auth.two-factor", fallbackLabel: "Two-factor authentication", href: "/account/security", categoryKey: "search.category.action", fallbackCategory: "Action", keywordsKey: "search.keywords.twoFactor" },
	{ labelKey: "preferencesPage.category.personal.title", fallbackLabel: "Personal preferences", href: "/settings#personal-preferences", categoryKey: "search.category.action", fallbackCategory: "Action", keywordsKey: "search.keywords.personalPreferences" },
	// Tasks people search for by what they want done rather than by page name.
	{ labelKey: "search.task.runCommand", fallbackLabel: "Run a command on servers", href: "/commands", categoryKey: "search.category.task", fallbackCategory: "Task", keywordsKey: "search.keywords.task.runCommand", requiredPermission: "command:create" },
	{ labelKey: "search.task.addServer", fallbackLabel: "Add a server", href: "/servers#servers-create", categoryKey: "search.category.task", fallbackCategory: "Task", keywordsKey: "search.keywords.task.addServer", requiredPermission: "server:write" },
	{ labelKey: "search.task.createUser", fallbackLabel: "Create a user account", href: userCreateHref(), categoryKey: "search.category.task", fallbackCategory: "Task", keywordsKey: "search.keywords.task.createUser", requiredPermission: "user:manage" },
	{ labelKey: "search.task.configureSmtp", fallbackLabel: "Set up email notifications (SMTP)", href: "/settings#smtp", categoryKey: "search.category.task", fallbackCategory: "Task", keywordsKey: "search.keywords.task.configureSmtp", requiredPermission: "user:manage" },
	{ labelKey: "search.task.createBackup", fallbackLabel: "Create a backup", href: "/backups", categoryKey: "search.category.task", fallbackCategory: "Task", keywordsKey: "search.keywords.task.createBackup", requiredPermission: "backup:create" },
	{ labelKey: "search.task.configureAi", fallbackLabel: "Set up AI models", href: aiProvidersHref(), categoryKey: "search.category.task", fallbackCategory: "Task", keywordsKey: "search.keywords.task.configureAi", requiredPermission: "ai:manage" },
	{ labelKey: "search.task.createApiToken", fallbackLabel: "Create an API token", href: apiTokenCreateHref(), categoryKey: "search.category.task", fallbackCategory: "Task", keywordsKey: "search.keywords.task.createApiToken", requiredPermission: "api-token:manage" },
];

function getKeywords(key: string | undefined, locale: Locale): string[] {
	if (!key) return [];
	const translated = translate(key, locale);
	return translated === key ? [] : translated.split("|").filter(Boolean);
}

function translateOptional(key: string | undefined, locale: Locale): string | undefined {
	if (!key) return undefined;
	const translated = translate(key, locale);
	return translated === key ? undefined : translated;
}

export function localizeSearchItems(locale: Locale): LocalSearchItem[] {
	return searchItemDefinitions.map((item) => ({
		label: translate(item.labelKey, locale) === item.labelKey ? item.fallbackLabel : translate(item.labelKey, locale),
		href: item.href,
		category: translate(item.categoryKey, locale) === item.categoryKey ? item.fallbackCategory : translate(item.categoryKey, locale),
		description: translateOptional(item.descKey, locale),
		keywords: getKeywords(item.keywordsKey, locale),
		requiredPermission: item.requiredPermission,
	}));
}

export function getSearchItems(locale: Locale = "zh"): SearchItem[] {
	return localizeSearchItems(locale);
}
