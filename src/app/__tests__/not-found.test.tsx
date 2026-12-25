import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { getServerLocale } from "@/lib/i18n/translations";
import NotFoundPage from "../not-found";

vi.mock("@/lib/i18n/translations", async (load) => ({
  ...await load<typeof import("@/lib/i18n/translations")>(),
  getServerLocale: vi.fn(),
}));

it.each([
  ["zh", "找不到这个页面", "返回首页"],
  ["en", "We couldn’t find this page", "Return home"],
] as const)("shows the code once and offers a way home in %s", async (locale, title, home) => {
  vi.mocked(getServerLocale).mockResolvedValueOnce(locale);
  render(await NotFoundPage());
  expect(screen.getAllByText("404")).toHaveLength(1);
  expect(screen.getByRole("heading", { name: title })).toBeVisible();
  expect(screen.getByRole("link", { name: home })).toHaveAttribute("href", "/");
});
