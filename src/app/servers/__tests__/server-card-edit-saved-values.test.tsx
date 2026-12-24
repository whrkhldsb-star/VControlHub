import { fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { ServerCardEditForm } from "../server-card-edit-form";
import { SshKeyOptionsProvider } from "../ssh-key-options";
import { detailsServer } from "./server-fixture";

vi.mock("@/components/submit-button", () => ({ SubmitButton: ({ children }: { children: React.ReactNode }) => <button type="submit">{children}</button> }));

const form = (saved: Parameters<typeof detailsServer>[0]) => (
  <SshKeyOptionsProvider sshKeys={[{ id: "key-a", name: "A" }, { id: "key-b", name: "B" }] as never}>
    <ServerCardEditForm server={detailsServer({ name: "hk-node-01", connectionType: "SSH_KEY", sshKeyId: "key-a", ...saved })} editAction={vi.fn()} editState={{}} />
  </SshKeyOptionsProvider>
);
const sent = () => { const data = new FormData(screen.getByRole("form") as HTMLFormElement); return [data.get("sshKeyId"), data.get("costCurrency")]; };

it("sends what was saved last, not what the form was opened with, when it is saved again", () => {
  const { rerender } = render(form({}), { locale: "en" });
  expect(sent()).toEqual(["key-a", "CNY"]);
  const node = screen.getByRole("form") as HTMLFormElement;
  fireEvent.change(node.elements.namedItem("costCurrency") as HTMLSelectElement, { target: { value: "USD" } });
  fireEvent.change(node.elements.namedItem("sshKeyId") as HTMLSelectElement, { target: { value: "key-b" } });
  expect(sent()).toEqual(["key-b", "USD"]);
  // What React does after the action has succeeded, and the page's refresh behind it.
  node.reset();
  rerender(form({ sshKeyId: "key-b", costCurrency: "USD" }));
  expect(sent()).toEqual(["key-b", "USD"]);
});
