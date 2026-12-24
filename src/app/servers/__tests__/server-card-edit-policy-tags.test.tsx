import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

import { ServerCardEditForm } from "../server-card-edit-form";
import { SshKeyOptionsProvider } from "../ssh-key-options";
import { detailsServer } from "./server-fixture";

vi.mock("@/components/submit-button", () => ({
  SubmitButton: ({ children }: { children: React.ReactNode }) => <button type="submit">{children}</button>,
}));

function renderForm(server: Parameters<typeof detailsServer>[0] = {}) {
  return render(
    <SshKeyOptionsProvider sshKeys={[]}>
      <ServerCardEditForm server={detailsServer({ name: "hk-node-01", tags: ["web"], ...server })} editAction={vi.fn()} editState={{}} />
    </SshKeyOptionsProvider>,
    { locale: "en" },
  );
}

describe("server edit form — approval policy tags, for administrators only", () => {
  it("edits policy tags for a platform administrator and submits them as policyTags", () => {
    const { container } = renderForm({ canTransfer: true, policyTags: ["prod", "pci"] });
    const input = screen.getByLabelText("Approval policy tags (administrators only)") as HTMLInputElement;
    expect(input.name).toBe("policyTags");
    expect(input.value).toBe("prod,pci");
    const form = container.querySelector("form")!;
    expect(new FormData(form).get("policyTags")).toBe("prod,pci");
  });

  it("renders nothing of the field for anyone else, so the form never sends policyTags", () => {
    const { container } = renderForm({ policyTags: ["prod"] });
    expect(screen.queryByLabelText("Approval policy tags (administrators only)")).not.toBeInTheDocument();
    expect(container.querySelector("[name='policyTags']")).toBeNull();
    expect(new FormData(container.querySelector("form")!).has("policyTags")).toBe(false);
  });

  it("does the same for a Windows server", () => {
    renderForm({ operatingSystem: "WINDOWS", canTransfer: true, policyTags: [] });
    expect(screen.getByLabelText("Approval policy tags (administrators only)")).toHaveValue("");
  });
});
