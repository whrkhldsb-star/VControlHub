import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

import { ServerCardEditForm } from "../server-card-edit-form";
import { SshKeyOptionsProvider } from "../ssh-key-options";

vi.mock("@/components/submit-button", () => ({
  SubmitButton: ({ children }: { children: React.ReactNode }) => <button type="submit">{children}</button>,
}));

function renderForm(props: Partial<React.ComponentProps<typeof ServerCardEditForm>> = {}) {
  return render(
    <SshKeyOptionsProvider sshKeys={[]}>
      <ServerCardEditForm
        serverId="srv_1"
        serverName="hk-node-01"
        host="203.0.113.10"
        port={22}
        username="root"
        connectionType="PASSWORD"
        description={null}
        tags={["web"]}
        costAutoSync={false}
        costMonthlyAmount={null}
        costCurrency="CNY"
        costProvider={null}
        costLastSyncedAt={null}
        editAction={vi.fn()}
        editState={{}}
        {...props}
      />
    </SshKeyOptionsProvider>,
    { locale: "en" },
  );
}

describe("server edit form — admin-only approval policy tags (R20 Item 1)", () => {
  it("edits policy tags for a platform administrator and submits them as policyTags", () => {
    const { container } = renderForm({ canEditPolicyTags: true, policyTags: ["prod", "pci"] });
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
    renderForm({ operatingSystem: "WINDOWS", canEditPolicyTags: true, policyTags: [] });
    expect(screen.getByLabelText("Approval policy tags (administrators only)")).toHaveValue("");
  });
});
