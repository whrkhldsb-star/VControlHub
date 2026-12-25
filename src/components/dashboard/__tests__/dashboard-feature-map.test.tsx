import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DashboardFeatureMap } from "../dashboard-feature-map";
import { NavigationVisibilityProvider } from "@/components/navigation-visibility";
import { I18nProvider } from "@/lib/i18n/provider";

describe("DashboardFeatureMap", () => {
  it("counts only pages both shown by the installation and admitted for this account", () => {
    render(
      <I18nProvider initialLocale="zh">
        <NavigationVisibilityProvider hiddenPages={["/tickets", "/media"]}>
          <DashboardFeatureMap visibleHrefs={["/dashboard", "/tickets", "/files", "/media"]} />
        </NavigationVisibilityProvider>
      </I18nProvider>,
    );
    expect(screen.getByText(/2 个页面/)).toBeInTheDocument();
    expect(screen.queryByText("工单与集成")).not.toBeInTheDocument();
    expect(screen.queryByText("媒体库")).not.toBeInTheDocument();
    expect(screen.getByText("文件管理")).toBeInTheDocument();
  });

  it("lists the pages an account can open under the sidebar's groups, leaving out groups it cannot open", () => {
    render(
      <I18nProvider initialLocale="zh">
        <DashboardFeatureMap visibleHrefs={["/dashboard", "/itsm", "/backups", "/status", "/users"]} />
      </I18nProvider>,
    );

    const groups = screen.getAllByRole("heading", { level: 3, hidden: true }).map((heading) => heading.textContent);
    expect(groups).toEqual(["总览", "工单与集成", "平台运维", "组织与系统"]);
    expect(screen.getByRole("link", { name: /备份与迁移/, hidden: true })).toHaveAttribute("href", "/backups");
    expect(screen.getByText(/5 个页面/)).toBeInTheDocument();
  });
});
