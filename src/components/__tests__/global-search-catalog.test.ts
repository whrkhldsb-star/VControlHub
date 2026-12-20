import { describe, expect, it } from "vitest";

import { getSearchItems, searchItemMetadata } from "../global-search-catalog";
import { navItems } from "../nav-items";
import { en, zh } from "@/lib/i18n/dictionaries/search";
import { aiProvidersHref, apiTokenCreateHref, userCreateHref } from "@/lib/ui/deep-links";

describe("global search catalog", () => {
	it("does not include stale routes for renamed pages", () => {
		const hrefs = getSearchItems().map((item) => item.href);

		expect(hrefs).toContain("/quick-services");
		expect(hrefs).toContain("/backups");
		expect(hrefs).toContain("/servers");
		expect(hrefs).not.toContain("/quickservice");
		expect(hrefs).not.toContain("/backup");
		expect(hrefs).not.toContain("/ssh");
	});

	it("gives every navigation page search words in both languages", () => {
		for (const item of navItems) {
			expect(searchItemMetadata[item.href]?.keywordsKey, item.href).toBeTruthy();
			for (const locale of ["zh", "en"] as const) {
				const entry = getSearchItems(locale).find((searchItem) => searchItem.href === item.href);
				expect(entry?.keywords?.length, `${item.href} ${locale}`).toBeGreaterThan(0);
			}
		}
	});

	it("separates search words with a bar, never with spaces alone", () => {
		for (const dictionary of [zh, en]) {
			expect(dictionary["search.keywords.knowledge"]).toContain("|");
		}
	});

	it("describes every navigation page under its name", () => {
		const items = getSearchItems("en");
		for (const navItem of navItems) {
			const item = items.find((entry) => entry.href === navItem.href && entry.description);
			expect(item?.description, navItem.href).toBeTruthy();
		}
	});

	it("files every navigation page under the sidebar group it sits in", () => {
		const category = (locale: "zh" | "en", href: string) =>
			getSearchItems(locale).find((item) => item.href === href && item.description)?.category;
		expect(category("zh", "/backups")).toBe("平台运维");
		expect(category("zh", "/status")).toBe("平台运维");
		expect(category("zh", "/itsm")).toBe("工单与集成");
		expect(category("zh", "/users")).toBe("组织与系统");
		expect(category("en", "/settings")).toBe("Organization & system");
		expect(category("en", "/commands")).toBe("Automation & approvals");
	});

	it("lists tasks by what people want done, each behind the permission it needs", () => {
		const hrefs = getSearchItems("en").map((item) => `${item.href} ${item.label}`);
		// A task lands on the form it names, not on the page that holds it.
		expect(hrefs).toEqual(expect.arrayContaining([
			"/servers#servers-create Add a server",
			`${userCreateHref()} Create a user account`,
			"/settings#smtp Set up email notifications (SMTP)",
			"/backups Create a backup",
			`${aiProvidersHref()} Set up AI models`,
			`${apiTokenCreateHref()} Create an API token`,
		]));
		expect(userCreateHref()).toBe("/users?create=1");
		expect(apiTokenCreateHref()).toBe("/api-tokens?create=1");
		expect(aiProvidersHref()).toBe("/ai?panel=providers");
	});

	it("returns from changing the password to the security page it belongs to", () => {
		const changePassword = getSearchItems("en").find((item) => item.label === "Change password");
		expect(changePassword?.href).toBe("/account/password?next=%2Faccount%2Fsecurity");
	});
});
