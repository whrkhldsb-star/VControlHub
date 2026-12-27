import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { getActiveWorkSnapshot } from "@/lib/forms/active-work-guard";
import { api } from "@/lib/http/api-client";
import { DirectCommandComposer, type ComposerProps } from "@/components/command/direct-command-composer";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const servers = [{ id: "a", name: "Alpha", host: "a.local" }, { id: "b", name: "Beta", host: "b.local" }, { id: "c", name: "Offline", host: "c.local", available: false }];
const command = vi.fn();
const template = vi.fn();
function mount(props: Partial<ComposerProps> = {}) {
  return renderWithI18n(<DirectCommandComposer servers={servers} allowDirectExecution initial={{ command: "uptime", serverIds: ["a", "c", "out-of-scope"] }} {...props} />, { locale: "en" });
}
beforeEach(() => {
  command.mockReset().mockResolvedValue({ command: { id: "cmd/1", status: "PENDING_APPROVAL", riskLevel: "high", targets: [{}] } });
  template.mockReset();
  vi.mocked(api.post).mockReset().mockImplementation(async (url, body) => {
    if (url === "/api/commands") return command(body);
    if (url === "/api/command-templates") return template(body);
    if (url !== "/api/commands/preview") throw Error(url);
    return { preview: { riskLevel: "low", riskReasons: ["low.readonly_inspect"], denylisted: false, requiresApproval: !!(body as { approvalRequired?: boolean }).approvalRequired } };
  });
});

it("protects edits until submission, leaving a prefilled command and a fresh form clean", async () => {
  mount();
  const mayLeave = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(mayLeave()).toBe(true);
  const editor = screen.getByLabelText("Command");
  fireEvent.change(editor, { target: { value: "uptime -p" } });
  expect(mayLeave()).toBe(false);
  expect(getActiveWorkSnapshot().dirtyForms).toBe(1);
  await screen.findByText("Inspects system state without changing it.");
  fireEvent.click(screen.getByRole("button", { name: "Confirm and run now" }));
  await screen.findByText("Command receipt");
  // The receipt can render before the draft guard's effects have cleaned up.
  await waitFor(() => expect(getActiveWorkSnapshot().dirtyForms).toBe(0));
  expect(mayLeave()).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Compose another command" }));
  expect(screen.getByLabelText("Command")).toHaveValue("");
  expect(mayLeave()).toBe(true);
});

it("keeps the search available when a populated inventory has no matches", () => {
  mount({ initial: {} });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "unlisted" } });
  expect(screen.getByText("No matching servers")).toBeVisible();
  expect(screen.queryByText("No servers to select yet")).toBeNull();
  fireEvent.change(search, { target: { value: "Alpha" } });
  expect(screen.getByLabelText(/Alpha/)).toBeEnabled();
  expect(screen.queryByText("No matching servers")).toBeNull();
});

it("preselects only available targets, dispatches to several servers at once and uses the server receipt", async () => {
  mount({ canReadRequests: true, canReadTasks: true });
  expect(screen.getByLabelText(/Alpha/)).toBeChecked();
  expect(screen.getByLabelText(/Offline/)).not.toBeChecked();
  fireEvent.click(screen.getByLabelText(/Beta/));
  expect(await screen.findByText("Inspects system state without changing it.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Confirm and run now" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  // The receipt shows a localized status.
  expect(await screen.findByText("Pending approval")).toBeVisible(); expect(screen.queryByText("PENDING_APPROVAL")).toBeNull();
  expect(screen.getByText("Targets: 1")).toBeVisible(); expect(screen.getByText(/High/)).toBeVisible();
  // A blank title is a neutral label, never a copy of the (possibly secret) command line.
  expect(command.mock.calls[0]![0]).toMatchObject({ title: "Run server command", serverIds: ["a", "b"] });
  expect(command.mock.calls[0]![0].title).not.toContain("uptime");
  expect(command.mock.calls[0]![0]).not.toHaveProperty("approvalRequired");
  expect(screen.getByRole("link", { name: "View request details" })).toHaveAttribute("href", "/requests?requestId=cmd%2F1");
  expect(screen.getByRole("link", { name: "View operation tasks" })).toHaveAttribute("href", "/operation-tasks");
  expect(template).not.toHaveBeenCalled();
});

it.each([false, true])("requires peer review when forced or explicitly selected (executor=%s)", async executor => {
  mount({ allowDirectExecution: executor });
  const peer = screen.queryByLabelText("Request peer review");
  if (executor) fireEvent.click(peer!); else expect(peer).toBeNull();
  expect(await screen.findByText("Will queue for approval")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Request approval" }));
  expect(command).toHaveBeenCalledWith(expect.objectContaining({ approvalRequired: true }));
  await screen.findByText("Command receipt"); expect(screen.queryByRole("link")).toBeNull();
});

it("previews a rerun for review until an executor explicitly opts out", async () => {
  mount({ initial: { command: "whoami", serverIds: ["a"], peerReview: true, reviewComment: "Wait for the window." } });
  expect(await screen.findByText("Will queue for approval")).toBeVisible();
  expect(api.post).toHaveBeenCalledWith("/api/commands/preview", expect.objectContaining({ approvalRequired: true }), expect.anything());
  fireEvent.click(screen.getByLabelText("Request peer review"));
  expect(screen.getByRole("button", { name: "Confirm and run now" })).toBeDisabled();
  await screen.findByText("Low");
  expect(screen.getByRole("button", { name: "Confirm and run now" })).toBeEnabled();
  expect(vi.mocked(api.post).mock.calls.at(-1)?.[1]).not.toHaveProperty("approvalRequired");
  expect(command).not.toHaveBeenCalled();
});

it("saves a template independently and never redispatches when retrying", async () => {
  template.mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce({ template: {} });
  mount({ allowDirectExecution: false });
  expect(screen.getByLabelText("Save as template")).not.toBeChecked();
  fireEvent.click(screen.getByLabelText("Save as template"));
  fireEvent.change(screen.getByLabelText("Template name"), { target: { value: "Inspect uptime" } });
  await screen.findByText("Will queue for approval");
  fireEvent.click(screen.getByRole("button", { name: "Request approval" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry save template" }));
  await screen.findByText("Template saved."); expect(command).toHaveBeenCalledTimes(1); expect(template).toHaveBeenCalledTimes(2);
  expect(template.mock.calls[0]).toEqual(template.mock.calls[1]);
});

it("rechecks a copied command before a fresh submission and leaves its saved template alone", async () => {
  mount({ initial: { command: "uptime", reason: "check health", serverIds: ["a", "b"] } });
  fireEvent.click(screen.getByLabelText("Save as template"));
  fireEvent.change(screen.getByLabelText("Template name"), { target: { value: "Inspect uptime" } });
  await screen.findByText("Low");
  const submit = () => screen.getByRole("button", { name: "Confirm and run now" });
  fireEvent.click(submit());
  await screen.findByText("Template saved.");
  fireEvent.click(screen.getByRole("button", { name: "Edit a copy of this command" }));
  expect(screen.getByLabelText("Command")).toHaveValue("uptime");
  expect(screen.getByLabelText(/Beta/)).toBeChecked();
  expect(screen.getByLabelText("Save as template")).not.toBeChecked();
  expect(submit()).toBeDisabled();
  await screen.findByText("Low");
  expect(command).toHaveBeenCalledTimes(1);
  fireEvent.click(submit());
  await screen.findByText("Command receipt");
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[1]![0]).toMatchObject({ reason: "check health", serverIds: ["a", "b"] });
  expect(command.mock.calls[1]![0].idempotencyKey).not.toBe(command.mock.calls[0]![0].idempotencyKey);
  expect(template).toHaveBeenCalledOnce();
});

it("does not dispatch against an old preview after the command changes", async () => {
  mount(); await screen.findByText("Low");
  vi.mocked(api.post).mockRejectedValue(Error("offline"));
  fireEvent.change(screen.getByLabelText("Command"), { target: { value: "whoami" } });
  expect(screen.getByRole("button", { name: "Confirm and run now" })).toBeDisabled();
  expect(await screen.findByText(/Could not check/)).toBeVisible();
  expect(command).not.toHaveBeenCalled();
});

it("preserves persisted order rather than inventory order through preview and submit", async () => {
  mount({ allowDirectExecution: false, initial: { command: "uptime", serverIds: ["b", "a"], canaryFirst: true, originalCanaryId: "b", maxConcurrency: 2, stopOnFailure: true } });
  await screen.findByText("Will queue for approval");
  const payload = { serverIds: ["b", "a"], canaryFirst: true, maxConcurrency: 2, stopOnFailure: true };
  expect(screen.getByLabelText("Target #1 (canary)")).toHaveValue("b");
  expect(screen.getByText(/Start on Beta\. If it succeeds, run the remaining 1 server, up to 1 at once\./)).toBeVisible();
  expect(screen.getByText(/Work already started continues/)).toBeVisible();
  expect(api.post).toHaveBeenCalledWith("/api/commands/preview", expect.objectContaining(payload), expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "Request approval" }));
  await screen.findByText("Command receipt"); expect(command).toHaveBeenCalledWith(expect.objectContaining(payload));
});

it.each(["replace", "disable"])("blocks an unavailable rerun canary until the operator chooses to %s it", async action => {
  mount({ allowDirectExecution: false, initial: { command: "uptime", serverIds: ["c", "a", "b"], canaryFirst: true, originalCanaryId: "c" } });
  expect(screen.getByText(/previous canary is unavailable/)).toBeVisible();
  const submit = screen.getByRole("button", { name: "Request approval" }); expect(submit).toBeDisabled();
  if (action === "replace") fireEvent.change(screen.getByLabelText("Target #1 (canary)"), { target: { value: "b" } });
  else fireEvent.click(screen.getByLabelText("Canary first"));
  await screen.findByText("Will queue for approval"); fireEvent.click(submit); await screen.findByText("Command receipt");
  expect(command).toHaveBeenCalledWith(expect.objectContaining({ canaryFirst: action === "replace", serverIds: action === "replace" ? ["b", "a"] : ["a", "b"] }));
});

it("S1-P2-5: says why the command will wait, which targets set the policy, and where an administrator changes it", async () => {
  vi.mocked(api.post).mockResolvedValue({ preview: { riskLevel: "high", riskReasons: [], denylisted: false, requiresApproval: true, effectivePolicy: "high_risk",
    reason: "risk_high", canBypassApproval: false, policy: { overridden: false, degraded: false, platformPolicy: "high_risk", matchedRules: [], strictestTargetIds: ["b"] } } });
  const view = mount({ canManagePolicy: true, initial: { command: "systemctl restart app", serverIds: ["a", "b"] } });
  const reason = await screen.findByText(/rated high risk/);
  expect(reason).toHaveAttribute("data-approval-reason", "risk_high");
  expect(reason).toHaveTextContent("The strictest policy comes from: Beta.");
  expect(within(reason).getByRole("link", { name: "Change the approval policy in Settings" })).toHaveAttribute("href", "/settings#approval-overrides");
  view.unmount();
  // Without the administrator's permission the reason is still given, the link is not.
  mount({ initial: { command: "systemctl restart app", serverIds: ["a", "b"] } });
  expect(await screen.findByText(/rated high risk/)).toBeVisible(); expect(screen.queryByRole("link", { name: /approval policy/ })).toBeNull();
});

it("S1-P2-5: a review the caller chose says so, and that the command could have run directly", async () => {
  vi.mocked(api.post).mockResolvedValue({ preview: { riskLevel: "low", riskReasons: [], denylisted: false, requiresApproval: true, effectivePolicy: "never", reason: "requested", canBypassApproval: true } });
  mount(); fireEvent.click(screen.getByLabelText("Request peer review"));
  const reason = await screen.findByText(/You asked for a review/);
  expect(reason).toHaveAttribute("data-approval-reason", "requested"); expect(reason).toHaveTextContent("would run directly");
});

it("Ops polish: rollout controls appear only once there is more than one target, and none of it is sent for one", async () => {
  mount();
  expect(screen.queryByLabelText("Canary first")).toBeNull(); expect(screen.queryByLabelText("Stop on failure")).toBeNull();
  await screen.findByText("Low");
  expect(api.post).toHaveBeenLastCalledWith("/api/commands/preview", expect.objectContaining({ serverIds: ["a"], canaryFirst: false, stopOnFailure: false }), expect.anything());
  fireEvent.click(screen.getByLabelText(/Beta/));
  expect(screen.getByLabelText("Canary first")).toBeVisible();
});

it("shows the evaluated approval rules and degraded warning without exposing redacted tag metadata", async () => {
  vi.mocked(api.post).mockResolvedValue({ preview: { riskLevel: "low", riskReasons: [], requiresApproval: true, effectivePolicy: "always",
    policy: { overridden: true, degraded: true, platformPolicy: "high_risk", matchedRules: [{ id: "secret-id", scope: "tag", serverTag: null, scopeKey: "hidden-scope" }] } } });
  mount(); expect(await screen.findByText("Approval policy override applied")).toBeVisible();
  expect(screen.getByText("Platform approval: High risk only. Effective approval: Always required.")).toBeVisible();
  expect(screen.getByText("Server tag rule")).toBeVisible(); expect(screen.getByText(/could not be fully evaluated/)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/secret-id|hidden-scope/);
});

it("turns the text for a Windows server into a PowerShell script, and refuses one it would cut before it is sent", async () => {
  vi.mocked(api.post).mockImplementation(async (url, body) => {
    if (url === "/api/commands") return command(body);
    const text = (body as { command: string }).command;
    return { preview: { riskLevel: "low", riskReasons: [], denylisted: false, requiresApproval: false,
      refusal: text.startsWith("#!powershell") || !text.includes("\n") ? null : "Only the first line would run." } };
  });
  mount({ servers: [{ id: "w", name: "Win", host: "w.local", operatingSystem: "WINDOWS" }, { id: "l", name: "Lin", host: "l.local", operatingSystem: "LINUX" }],
    initial: { command: "Get-Date\nGet-Service", serverIds: ["w"] } });
  expect(await screen.findByText("Only the first line would run.")).toBeVisible();
  const submit = screen.getByRole("button", { name: "Confirm and run now" });
  expect(submit).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Write a PowerShell script" }));
  expect(screen.getByLabelText("Command")).toHaveValue("#!powershell\nGet-Date\nGet-Service");
  expect(screen.getByText(/the rest runs as a PowerShell script/)).toBeVisible();
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await screen.findByText("Command receipt");
  expect(command).toHaveBeenCalledWith(expect.objectContaining({ command: "#!powershell\nGet-Date\nGet-Service", serverIds: ["w"] }));
});

it("says nothing about PowerShell where not every server is a Windows one", async () => {
  mount({ servers: [{ id: "w", name: "Win", host: "w.local", operatingSystem: "WINDOWS" }, { id: "l", name: "Lin", host: "l.local", operatingSystem: "LINUX" }],
    initial: { command: "hostname", serverIds: ["w", "l"] } });
  await screen.findByText("Low");
  expect(screen.queryByText(/PowerShell|cmd\.exe/)).toBeNull();
});
