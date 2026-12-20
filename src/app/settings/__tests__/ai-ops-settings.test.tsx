import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { SettingsClient } from "../settings-client";
import { getSectionSaveKeys, SETTINGS_SCHEMA } from "../field-schema";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it("links to the provider selector and saves mode independently of the provider binding", () => {
	renderWithI18n(<SettingsClient canManage showCategoryNav={false} visibleSectionIds={["aiOps"]}
		reveal={{ id: "aiOps" }} settings={{ "ai.ops.mode": "recommendation", "ai.ops.provider": "existing" }} />);
	expect(screen.getByRole("link", { name: "到智能运维选择 AI 提供商" })).toHaveAttribute("href", "/ai-ops#ai-ops-settings");
	expect(screen.queryByRole("textbox")).toBeNull();
	expect(getSectionSaveKeys(SETTINGS_SCHEMA.find((section) => section.id === "aiOps")!)).toEqual(["ai.ops.mode"]);
});
