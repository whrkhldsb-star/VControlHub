import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderDeploymentCommand } from "@/lib/deployment/variables";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { CommandText } from "../command-text";

describe("CommandText", () => {
  it("shows a template's command as a person would have typed it, and keeps the text as sent at hand", () => {
    const sent = renderDeploymentCommand("rm -rf {{dir}}", { dir: "/srv/app-old" });
    renderWithI18n(<CommandText command={sent} label="Command" />);
    expect(screen.getByLabelText("Command")).toHaveTextContent("rm -rf /srv/app-old");
    expect(screen.getByLabelText("Command").textContent).toBe("rm -rf /srv/app-old");
    const details = screen.getByText("平台实际发送的命令").closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(details.querySelector("pre")!.textContent).toBe(sent);
  });

  it("shows any other command as it is, with nothing to unfold", () => {
    const { container } = renderWithI18n(<CommandText command={"df -h\nuptime"} />);
    expect(container.querySelector("pre")!.textContent).toBe("df -h\nuptime");
    expect(container.querySelector("details")).toBeNull();
  });
});
