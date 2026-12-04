/** Wave B, AW3: exercise the reviewed command transactions, disclosure boundaries and recovery paths. */
import { spawnSync } from "node:child_process";
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { createAiChatResponse, createAiContinueResponse } from "@/lib/ai/chat-orchestrator";
import { buildCommand } from "@/lib/ai/hosted-command-builder";
import { decodeAssistantDisclosure, emptyDisclosureDependencies, encodeAssistantDisclosure, evaluateDisclosureDependencies,
  MAX_RECORDED_DISCLOSURE_SOURCES, mergeDisclosureDependencies, type DisclosureDependencies } from "@/lib/ai/hosted-disclosure";
import { hostedEndpointFingerprint } from "@/lib/ai/hosted-endpoint";
import { getHostedActionLiveStatus, projectHostedActionForViewer } from "@/lib/ai/hosted-outcome";
import { confirmHostedAction, createHostedAction, getPendingActions, recoverInterruptedHostedActions } from "@/lib/ai/hosted-service";
import { getToolByName } from "@/lib/ai/hosted-tools";
import { executeAutomationProposal, materializeAutomationProposal } from "@/lib/ai/automation-service";
import { getConversationById } from "@/lib/ai/service-crud";
import { serializeConversation } from "@/lib/ai/service-serialize";
import { approvalReceiptId } from "@/lib/command/approval-identity";
import { createCommandRequest } from "@/lib/command/service-requests";
import { BusinessError, ForbiddenError, ValidationError } from "@/lib/errors";
import { playbookRiskInputsSha256, renderPlaybookCommands, reviewedPlaybookGuards } from "@/lib/playbook/execution-definition";
import { executePlaybookChain } from "@/lib/playbook/executor";
import type { PlaybookStep } from "@/lib/playbook/types";
import { lockScheduledTaskForDispatch } from "@/lib/scheduled-task/dispatch-guard";
import { retryScheduledTask } from "@/lib/scheduled-task/service";

const { db, provider, retrieval, search, reserve, claim, tails } = vi.hoisted(() => ({
  provider: vi.fn(), retrieval: vi.fn(), search: vi.fn(), reserve: vi.fn(), claim: vi.fn(), tails: vi.fn(),
  db: {
    aiConversation: { findFirst: vi.fn() }, aiMessage: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    aiHostedAction: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    commandTemplate: { findFirst: vi.fn() }, commandRequest: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() },
    commandTarget: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() }, server: { findMany: vi.fn(), count: vi.fn() },
    scheduledTask: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() }, knowledgeBase: { findMany: vi.fn() },
    playbook: { findFirst: vi.fn() }, playbookRun: { updateMany: vi.fn() }, setting: { findMany: vi.fn() }, user: { findUnique: vi.fn() },
    approvalPolicyOverride: { findMany: vi.fn() }, $queryRaw: vi.fn(), $transaction: vi.fn(),
  },
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/ai/service", async original => ({ ...await original<typeof import("@/lib/ai/service")>(), createMessage: reserve, claimContinuationGeneration: claim, sendChatRequest: provider }));
vi.mock("@/lib/ai/chat-generation", async original => ({ ...await original<typeof import("@/lib/ai/chat-generation")>(),
  assertChatGeneration: vi.fn(), finishChatGeneration: vi.fn(async () => {}), withChatGeneration: (_c: string, _u: string, write: (tx: typeof db) => unknown) => write(db) }));
vi.mock("@/lib/ai/knowledge", () => ({ buildKnowledgeContextForPrompt: retrieval, searchKnowledge: search }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: vi.fn(async () => {}), cancelActiveCommandChild: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandResult: vi.fn(async () => {}), notifyCommandPending: vi.fn(async () => {}), createNotification: vi.fn() }));
vi.mock("@/lib/command/target-output", () => ({ fetchTargetOutputTails: tails, COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8_000 }));
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/job/events", () => ({ recordJobEvent: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ assertPlaybookCommandStepsInScope: vi.fn() }));

type Row = Record<string, unknown>;
const now = new Date("2026-12-02T08:00:00Z");
const viewer: SessionPayload = { userId: "reader", username: "reader", roles: [], currentTeamId: "team", mustChangePassword: false,
  permissions: ["ai:chat", "server:read", "server:ssh", "command:read", "command:create", "command:execute", "playbook:run", "playbook:read"] };
const approver: SessionPayload = { ...viewer, permissions: [...viewer.permissions!, "command:approve"] };
const envelope = (deps: Partial<DisclosureDependencies> = {}) => encodeAssistantDisclosure({ ...emptyDisclosureDependencies(), ...deps });
const endpoint = (id: string) => ({ id, name: id, enabled: true, host: `${id}.test`, port: 22, username: "reviewer", connectionType: "SSH_KEY",
  sshKeyId: "key-1", managementMode: "DIRECT", agentTokenHash: null, operatingSystem: "LINUX", teamId: "team", hostKeySha256: "pin", policyTags: ["daily"] });
const sql = (template: TemplateStringsArray) => template.join("?");
const tx = db as unknown as Prisma.TransactionClient;
function card(actionType: string, params: Row = {}, extra: Row = {}) {
  return { id: "action", conversationId: "conv", messageId: "parent", toolCallId: "call", actionType, actionName: actionType,
    params: JSON.stringify(params), serverId: null, targetServerIds: [], teamId: "team", requesterId: viewer.userId,
    status: "COMPLETED", riskLevel: "low", result: null, errorMessage: null, createdAt: now, completedAt: now, ...extra };
}
function msg(id: string, role: string, content: string, extra: Row = {}) {
  return { id, role, content, hostedActions: [], imageUrls: envelope(), reasoningContent: null, toolCalls: "[]", toolCallId: null, createdAt: now, ...extra };
}
function conversation(messages: Row[] = [], extra: Row = {}) {
  db.aiConversation.findFirst.mockResolvedValue({ id: "conv", provider: { id: "provider" }, model: "test", hostingEnabled: true, automationMode: "ASSISTED",
    pinnedServerIds: [], createdAt: now, updatedAt: now, messages: [...messages].reverse(), ...extra });
}
function toolCall(name: string, args: Row = {}) { return { id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } }; }
function upstream(delta: Row) {
  return { response: new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`), providerType: "OPENAI", startTime: Date.now() };
}
const chat = (session = viewer) => createAiChatResponse({ session, reloadSession: async () => session, body: { conversationId: "conv", content: "next" }, locale: "en" });
const toolStream = (name: string, args?: Row) => upstream({ tool_calls: [{ index: 0, ...toolCall(name, args) }] });
const storedData = () => db.aiMessage.create.mock.calls.map(call => call[0].data);
const plan = { name: "Report uptime", plan: "Read uptime", reason: "Daily report", executionMode: "daily", dailyTime: "03:30", targetScope: "all", command: "uptime", approvalMode: "every_run" };
const commandStep: PlaybookStep = { id: "step", type: "run_command", name: "Inspect", retry: 2, timeoutSec: 12,
  config: { command: "echo {{label}}", variables: { label: "reviewed" }, serverIds: ["node"] } };

beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation((work: (client: typeof db) => unknown) => work(db));
  db.$queryRaw.mockResolvedValue([{ hostingEnabled: true, automationMode: "ASSISTED" }]);
  db.server.findMany.mockResolvedValue([]); db.server.count.mockResolvedValue(1);
  db.knowledgeBase.findMany.mockResolvedValue([]); db.aiHostedAction.findMany.mockResolvedValue([]);
  db.aiMessage.findMany.mockResolvedValue([]); db.aiMessage.findFirst.mockResolvedValue({ imageUrls: envelope() });
  db.aiMessage.create.mockResolvedValue({ id: "assistant" }); db.aiMessage.deleteMany.mockResolvedValue({ count: 1 });
  db.aiHostedAction.create.mockImplementation(({ data }) => ({ id: "action", ...data }));
  db.aiHostedAction.updateMany.mockResolvedValue({ count: 1 }); db.playbookRun.updateMany.mockResolvedValue({ count: 1 });
  db.commandRequest.findFirst.mockResolvedValue(null); db.commandRequest.findUnique.mockResolvedValue(null);
  db.setting.findMany.mockResolvedValue([]); db.approvalPolicyOverride.findMany.mockResolvedValue([]);
  retrieval.mockResolvedValue({ hits: [], context: "" }); reserve.mockResolvedValue({ id: "question" }); claim.mockResolvedValue({ id: "question" });
  conversation();
});

describe("reviewed execution", () => {
  it("S2-P1-1 / S3-P1-3: saves ordered endpoints and refuses drift during schedule creation, occurrence and manual retry", async () => {
    const a = endpoint("a"), b = endpoint("b");
    db.server.findMany.mockResolvedValue([b, a]);
    const proposal = await materializeAutomationProposal(plan, viewer);
    const expected = [a, b].map(hostedEndpointFingerprint);
    expect(proposal.targetEndpointFingerprints).toEqual(expected);
    db.server.findMany.mockResolvedValue([{ ...a, name: "z" }, b]); // Display order has changed since review.
    let live = [a, b];
    db.$queryRaw.mockImplementation((query: TemplateStringsArray) => sql(query).includes("FROM servers") ? live : []);
    db.scheduledTask.create.mockImplementation(({ data }) => data);
    await executeAutomationProposal(proposal, viewer, "proposal", "team");
    expect(db.scheduledTask.create.mock.lastCall![0].data).toMatchObject({ serverIds: ["a", "b"], expectedEndpointFingerprints: expected });
    live = [a, { ...b, sshKeyId: "new-key" }];
    await expect(executeAutomationProposal(proposal, viewer, "other", "team")).rejects.toThrow(BusinessError);
    expect(db.scheduledTask.create).toHaveBeenCalledOnce();

    const definition = { id: "task", name: "report", source: "AI", approvalRequired: false, command: "uptime", serverIds: ["a", "b"], expectedEndpointFingerprints: expected,
      expectedOperatingSystem: "LINUX", teamId: "team", createdById: viewer.userId, updatedAt: now, status: "ACTIVE", claimedOccurrenceAt: now, nextRunAt: now };
    const occurrence = { ...definition, taskId: "task", lease: now, revision: now, occurrence: now };
    db.scheduledTask.findUnique.mockResolvedValue(definition); db.scheduledTask.findFirst.mockResolvedValue(definition);
    await expect(lockScheduledTaskForDispatch(tx, occurrence)).rejects.toThrow(BusinessError);
    await expect(retryScheduledTask("task", viewer)).rejects.toThrow(BusinessError);
    expect(db.commandRequest.create).not.toHaveBeenCalled();
    live = [b, a];
    await expect(lockScheduledTaskForDispatch(tx, occurrence)).resolves.toMatchObject({ approvalRequired: false, recordEndpointReceipts: true });
    db.commandRequest.create.mockResolvedValue({ id: "request", teamId: "team", targets: [] });
    db.commandTarget.findMany.mockResolvedValue([a, b].map(server => ({ id: `target-${server.id}`, serverId: server.id, server })));
    await createCommandRequest({ title: "report", command: "uptime", submissionMode: "user", requesterId: viewer.userId, teamId: "team", serverIds: ["a", "b"], idempotencyKey: "scheduled-task:task:now" },
      undefined, undefined, undefined, { scheduledTaskGuard: client => lockScheduledTaskForDispatch(client, occurrence) });
    expect(db.executionLog.createMany.mock.lastCall![0].data.map((row: Row) => row.id)).toEqual([a, b].map(s => approvalReceiptId(`target-${s.id}`, s)));
    const legacy = { ...definition, expectedEndpointFingerprints: null };
    db.scheduledTask.findUnique.mockResolvedValue(legacy); db.scheduledTask.findFirst.mockResolvedValue(legacy);
    await expect(lockScheduledTaskForDispatch(tx, { ...occurrence, expectedEndpointFingerprints: null })).rejects.toThrow(BusinessError);
    await expect(retryScheduledTask("task", viewer)).rejects.toThrow(BusinessError);
    expect(db.commandRequest.create).toHaveBeenCalledOnce();
  });

  it.each([{ sshKeyId: "replacement" }, { host: "new.test" }, { operatingSystem: "WINDOWS" }, { policyTags: ["changed"] }])(
    "S2-P1-2: a reviewed step retry locks and checks the same endpoint and risk inputs: %j", async change => {
      const server = endpoint("node");
      const steps = [commandStep];
      const digest = playbookRiskInputsSha256(renderPlaybookCommands(steps), new Map([[server.id, server]]));
      const guards = reviewedPlaybookGuards(steps, digest);
      db.$queryRaw.mockResolvedValueOnce([server]).mockResolvedValue([{ ...server, ...change }]);
      await guards.checkRun(tx);
      db.server.findMany.mockResolvedValue([server]);
      const run = await executePlaybookChain({ reviewedCommand: guards.checkCommand, playbook: { id: "pb", steps }, runId: "run", dryRun: false, requesterId: viewer.userId, teamId: "team",
        resumeResults: [{ stepId: "step", attempt: 1, status: "running", startedAt: new Date().toISOString(), completedAt: "", summary: "" }] });
      expect(run.results[0]).toMatchObject({ status: "failed", attempt: 1, error: expect.any(String) });
      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
      expect(sql(db.$queryRaw.mock.lastCall![0])).toContain("FOR SHARE");
      expect(db.commandRequest.create).not.toHaveBeenCalled();
      await expect(guards.checkCommand(tx, "step", "edited", [server.id])).rejects.toThrow(ForbiddenError);
    });

  it("S2-P2-1: SSH credential reassignment invalidates a durable receipt even when host, login and host key match", () => {
    const server = endpoint("node");
    const original = approvalReceiptId("target", server);
    expect(approvalReceiptId("target", { ...server })).toBe(original);
    expect(approvalReceiptId("target", { ...server, sshKeyId: "key-2" })).not.toBe(original);
    expect(approvalReceiptId("target", { ...server, sshKeyId: null })).not.toBe(original);
  });
});

describe("sources of assistant replies and cards", () => {
  it.each(["list_command_templates", "list_scheduled_tasks"])("S2-P1-3: a revoked %s field hides its quotation, but its public listing can still be replayed", async kind => {
    const list = kind === "list_command_templates" ? { templates: [{ name: "Visible name", createdById: "another", command: "private-body", rollbackCommand: "private-rollback" },
      { name: "Mine", createdById: viewer.userId, command: "retained-detail", rollbackCommand: null }] }
      : { tasks: [{ name: "Visible name", createdById: "another", lastResult: "private-result" }, { name: "Mine", createdById: viewer.userId, lastResult: "retained-detail" }] };
    const action = card(kind, {}, { result: JSON.stringify(list) });
    conversation([msg("user", "user", "list"), msg("parent", "assistant", "", { toolCalls: JSON.stringify([toolCall(kind)]), hostedActions: [action] }),
      msg("action", "tool", JSON.stringify({ success: true, data: list }), { toolCallId: "call" }),
      msg("quote", "assistant", "private-quotation", { reasoningContent: "private-reasoning", imageUrls: envelope({ actions: ["action"] }) })]);
    expect(JSON.stringify(await getConversationById("conv", approver))).toContain("private-quotation");
    const wire = serializeConversation(await getConversationById("conv", viewer));
    expect(JSON.stringify(wire)).not.toContain("private-");
    provider.mockResolvedValueOnce(upstream({ content: "Visible name" }));
    await (await chat()).text();
    const sent = JSON.stringify(provider.mock.lastCall![0].messages);
    expect(sent).toContain("Visible name"); expect(sent).toContain("retained-detail"); expect(sent).not.toContain("private-");
    const dependencies = decodeAssistantDisclosure(storedData().at(-1)!.imageUrls)!;
    expect(dependencies.projectedListings).toEqual(["action"]);
    expect(dependencies.listingBodies).toEqual([[kind === "list_command_templates" ? "template" : "task", viewer.userId]]);
    const original = new Map([[action.id, action]]);
    expect(await evaluateDisclosureDependencies(viewer, [dependencies], db, original)).toEqual([true]);
    expect(await evaluateDisclosureDependencies({ ...viewer, userId: "other-reader" }, [dependencies], db, original)).toEqual([false]);
  });

  it("S2-P1-4: parent receipts protect out-of-page tool rows, pending/decision/poll cards and their linked command", async () => {
    const parent = msg("parent", "assistant", "parent detail", { imageUrls: envelope({ knowledgeBases: ["origin-kb"] }) });
    const action = { ...card("execute_command", { command: "parent-derived" }, { serverId: "node", commandRequestId: "request", errorMessage: "parent-error" }), message: parent };
    db.server.findMany.mockResolvedValue([endpoint("node")]); db.aiHostedAction.findFirst.mockResolvedValue(action);
    db.aiHostedAction.findMany.mockResolvedValue([action]); db.aiMessage.findFirst.mockResolvedValue(parent);
    conversation([msg("row", "tool", JSON.stringify({ actionId: "action", data: "parent-output" }), { toolCallId: "call" })]);
    db.knowledgeBase.findMany.mockResolvedValue([{ id: "origin-kb" }]);
    expect((await getPendingActions(viewer))[0]?.params).toContain("parent-derived");
    expect((await getConversationById("conv", viewer)).messages[0]?.content).toContain("parent-output");
    db.knowledgeBase.findMany.mockResolvedValue([]);
    const receipts = await Promise.all([getPendingActions(viewer), projectHostedActionForViewer(action, viewer), getHostedActionLiveStatus("action", viewer), getConversationById("conv", viewer).then(serializeConversation)]);
    expect(JSON.stringify(receipts)).not.toMatch(/parent-(derived|error|output)|origin-kb|parent detail/);
    expect(receipts[2]?.command).toBeNull(); expect(db.commandRequest.findFirst).not.toHaveBeenCalled(); expect(tails).not.toHaveBeenCalled();
  });

  it("S2-P1-3/S2-P1-4: a template-derived card uses the original owner receipt, never the client DTO", async () => {
    const row = card("create_automation_task", { templateId: "tpl", command: "rendered-body", rollbackCommand: "rollback-body", templateBodySource: { isBuiltin: false, createdById: "another-author" } });
    db.aiHostedAction.findFirst.mockResolvedValue(row);
    const allowed = await getHostedActionLiveStatus("action", approver);
    expect(allowed?.action.params).toContain("rendered-body"); expect(allowed?.action.params).not.toContain("another-author");
    expect((await getHostedActionLiveStatus("action", viewer))?.action.params).toBe("{}");
    expect((await getHostedActionLiveStatus("action", { ...viewer, userId: "another-author" }))?.action.params).toContain("rollback-body");
  });

  it("S2-P1-5: a result marked redacted can still name the command and target; only the empty marker needs no grant", async () => {
    const action = card("execute_command", { serverId: "node" }, { serverId: "node" });
    const replay = (content: Row) => conversation([msg("u", "user", "go"), msg("parent", "assistant", "", { toolCalls: JSON.stringify([toolCall("execute_command")]), hostedActions: [action] }),
      msg("action", "tool", JSON.stringify(content), { toolCallId: "call" })]);
    const node = endpoint("node");
    let visible = true; db.server.findMany.mockImplementation(() => visible ? [node] : []);
    replay({ redacted: true, data: null, command: "reviewed-command", targets: [{ serverId: "node" }] });
    reserve.mockImplementation(async () => { visible = false; return { id: "question" }; });
    await expect(chat()).rejects.toThrow(ForbiddenError); expect(provider).not.toHaveBeenCalled();
    visible = true; replay({ redacted: true, data: null }); provider.mockResolvedValueOnce(upstream({ content: "no details" }));
    expect(await (await chat()).text()).toContain("no details");
    expect(decodeAssistantDisclosure(storedData().at(-1)!.imageUrls)?.actions).toEqual([]);
  });

  it.each(["revoked", "missing", "malformed"])("S2-P1-6: requester polling and its error/result withhold %s knowledge hits", async state => {
    const data = { hits: [{ knowledgeBaseId: "kb", excerpt: "poll-excerpt" }] };
    db.knowledgeBase.findMany.mockResolvedValue([{ id: "kb" }]);
    const row = card("search_knowledge", { query: "poll-query" }, { result: JSON.stringify(data), errorMessage: "poll-error" });
    db.aiHostedAction.findFirst.mockResolvedValue(row);
    expect((await getHostedActionLiveStatus("action", viewer))?.action.result).toContain("poll-excerpt");
    if (state === "revoked") db.knowledgeBase.findMany.mockResolvedValue([]);
    else db.aiHostedAction.findFirst.mockResolvedValue({ ...row, result: JSON.stringify(state === "missing" ? { hits: [{ excerpt: "poll-excerpt" }] } : { hits: "poll-excerpt" }) });
    const poll = await getHostedActionLiveStatus("action", viewer);
    expect(poll?.action).toMatchObject({ params: "{}", result: null, errorMessage: null });
    expect(JSON.stringify(poll)).not.toMatch(/poll-(query|error|excerpt)/);
  });

  it.each(["persistence", "SSE", "provider", "answer", "malformed", "authorized"])("S2-P1-7: hosted knowledge checks exact hit provenance at %s", async boundary => {
    const hit = { content: "knowledge-excerpt", knowledgeBaseName: "KB", documentTitle: "Doc", chunkIndex: 0, score: 1,
      ...(boundary !== "malformed" && { knowledgeBaseId: "kb" }) };
    search.mockResolvedValue([hit]);
    const checks = { persistence: 0, SSE: 1, provider: 2, answer: 3, malformed: 0, authorized: Infinity }[boundary]!;
    let check = 0; db.knowledgeBase.findMany.mockImplementation(() => ++check <= checks ? [{ id: "kb" }] : []);
    provider.mockResolvedValueOnce(toolStream("search_knowledge", { query: "runbook" })).mockResolvedValueOnce(upstream({ content: "knowledge-quotation" }));
    const wire = await (await chat()).text();
    const stored = JSON.stringify(storedData());
    expect(stored.includes("knowledge-excerpt")).toBe(checks >= 1);
    expect(wire.includes("knowledge-excerpt")).toBe(checks >= 2);
    expect(provider).toHaveBeenCalledTimes(checks >= 3 ? 2 : 1);
    expect(stored.includes("knowledge-quotation")).toBe(boundary === "authorized");
    expect(wire.includes("knowledge-quotation")).toBe(boundary === "authorized");
    if (boundary === "authorized") expect(decodeAssistantDisclosure(storedData().at(-1)!.imageUrls)?.knowledgeBases).toEqual(["kb"]);
  });

  it("S2-P1-7: continuation revalidates the actual knowledge hits before submission and before releasing an answer", async () => {
    const data = { hits: [{ knowledgeBaseId: "source", excerpt: "settled-excerpt" }] };
    const action = card("search_knowledge", {}, { result: JSON.stringify(data) });
    const thread = [msg("u", "user", "inspect"), msg("parent", "assistant", "", { hostedActions: [action], toolCalls: JSON.stringify([toolCall("search_knowledge", { query: "inspect" })]) }),
      msg("action", "tool", JSON.stringify({ success: true, data }), { toolCallId: "call" })];
    conversation(thread);
    let visible = true; db.knowledgeBase.findMany.mockImplementation(() => visible ? [{ id: "source" }] : []);
    const run = () => createAiContinueResponse({ conversationId: "conv", session: viewer, reloadSession: async () => viewer, locale: "en" });
    claim.mockImplementationOnce(async () => { visible = false; return { id: "q" }; });
    await expect(run()).rejects.toThrow(ForbiddenError); expect(provider).not.toHaveBeenCalled();
    visible = true; provider.mockImplementationOnce(async () => { visible = false; return upstream({ content: "from-settled-excerpt" }); });
    expect(await (await run()).text()).not.toContain("from-settled-excerpt");
    expect(JSON.stringify(provider.mock.lastCall![0].messages)).toContain("settled-excerpt");
    expect(JSON.stringify(storedData())).not.toContain("from-settled-excerpt");
    provider.mockResolvedValueOnce(upstream({ content: "public reply" }));
    expect(await (await run()).text()).toContain("public reply");
    expect(JSON.stringify(provider.mock.lastCall![0].messages)).not.toContain("settled-excerpt");
  });

  it("S2-P1-8: legacy retrieval without a hosted search or citation withholds prose, reasoning and tool-only arguments across pages", async () => {
    conversation([msg("u", "user", "how?"), msg("quote", "assistant", "legacy-phrase", { imageUrls: "[]", reasoningContent: "legacy-thought" }),
      msg("tool-only", "assistant", "", { imageUrls: "[]", toolCalls: JSON.stringify([toolCall("search_knowledge", { query: "legacy-argument" })]) }),
      msg("current", "assistant", "modern reply")]);
    const projected = serializeConversation(await getConversationById("conv", viewer, { createdAt: now, id: "end" }));
    expect(JSON.stringify(projected)).not.toMatch(/legacy-(phrase|thought|argument)/); expect(projected.messages.at(-1)?.content).toBe("modern reply");
    retrieval.mockResolvedValue({ context: "legacy-excerpt", hits: [{}] });
    provider.mockResolvedValueOnce(upstream({ content: "ok" })); await (await chat()).text();
    expect(JSON.stringify(provider.mock.lastCall![0].messages)).not.toContain("legacy-");
  });

  it("S2-P2-5: overflow retains even the last live source; a compact unbounded envelope cannot release a future quotation", async () => {
    const ids = Array.from({ length: MAX_RECORDED_DISCLOSURE_SOURCES + 1 }, (_, i) => `kb-${i}`);
    const deps = mergeDisclosureDependencies({ ...emptyDisclosureDependencies(), knowledgeBases: ids });
    db.knowledgeBase.findMany.mockResolvedValue(ids.map(id => ({ id })));
    expect(await evaluateDisclosureDependencies(viewer, [deps], db)).toEqual([true]);
    db.knowledgeBase.findMany.mockResolvedValue(ids.slice(0, -1).map(id => ({ id })));
    expect(await evaluateDisclosureDependencies(viewer, [deps], db)).toEqual([false]);
    const stored = encodeAssistantDisclosure(deps); expect(stored.length).toBeLessThan(100);
    expect(await evaluateDisclosureDependencies(viewer, [decodeAssistantDisclosure(stored)!], db)).toEqual([false]);
    conversation([msg("u", "user", "recap"), msg("a", "assistant", "overflow-quotation", { imageUrls: stored })]);
    expect((await getConversationById("conv", viewer)).messages.at(-1)?.content).toBe("");
  });

  it.each(["chat", "continue"])("S2-P2-6: %s binds only prompt-visible pins, rechecking them before provider submission and answer persistence", async mode => {
    // A settled serverless card makes the same conversation eligible for continuation.
    const thread = [msg("u", "user", "inspect"), msg("parent", "assistant", "done", { hostedActions: [card("list_backups")] })];
    conversation(thread, { pinnedServerIds: ["readable", "hidden"] });
    let visible = true; db.server.findMany.mockImplementation(() => visible ? [endpoint("readable")] : []);
    const run = () => mode === "chat" ? chat() : createAiContinueResponse({ conversationId: "conv", session: viewer, reloadSession: async () => viewer, locale: "en" });
    const admit = mode === "chat" ? reserve : claim;
    admit.mockImplementationOnce(() => { visible = false; return { id: "q" }; });
    await expect(run()).rejects.toThrow(ForbiddenError); expect(provider).not.toHaveBeenCalled();
    visible = true; provider.mockImplementationOnce(() => { visible = false; return upstream({ content: "formerly-readable-pin" }); });
    const wire = await (await run()).text();
    const prompt = JSON.stringify(provider.mock.lastCall![0].messages); expect(prompt).toContain("readable"); expect(prompt).not.toContain("hidden");
    expect(wire).not.toContain("formerly-readable-pin"); expect(JSON.stringify(storedData())).not.toContain("formerly-readable-pin");
    visible = true; provider.mockResolvedValueOnce(upstream({ content: "ok" })); await (await run()).text();
    expect(decodeAssistantDisclosure(storedData().at(-1)!.imageUrls)?.servers).toEqual([{ id: "readable", teamId: "team", capability: "read" }]);
  });
});

describe("hosted decisions and recovery", () => {
  it.each(["run_playbook", "modify_config", "create_automation_task", "manage_cron", "rollback_config"])("S2-P2-4: %s rejects edits before claim, even if otherwise executable", async type => {
    db.aiHostedAction.findFirst.mockResolvedValue(card(type, {}, { status: "PENDING_APPROVAL" }));
    await expect(confirmHostedAction("action", viewer, { editedCommand: "uptime", acknowledgeCritical: true })).rejects.toThrow(ValidationError);
    expect(db.$transaction).not.toHaveBeenCalled(); expect(db.aiHostedAction.updateMany).not.toHaveBeenCalled(); expect(db.commandRequest.create).not.toHaveBeenCalled();
  });

  it("S2-P2-7: a complete page of still-running handoffs cannot starve a later unsettled terminal action", async () => {
    const alive = Array.from({ length: 50 }, (_, i) => ({ ...card("execute_command"), id: `a-${String(i).padStart(2, "0")}`, status: "EXECUTING", completedAt: null, commandRequestId: `cmd-${i}` }));
    const waiting = { ...card("list_servers"), id: "z", toolCallId: null, status: "COMPLETED", completedAt: null };
    db.commandRequest.findUnique.mockResolvedValue({ status: "RUNNING" });
    db.aiHostedAction.findMany.mockResolvedValueOnce(alive).mockResolvedValueOnce([waiting]);
    expect(await recoverInterruptedHostedActions(now)).toEqual({ recovered: 1 });
    expect(db.aiHostedAction.findMany.mock.lastCall![0]).toMatchObject({ orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      where: { AND: [{ OR: [{ createdAt: { gt: now } }, { createdAt: now, id: { gt: "a-49" } }] }] } });
    expect(db.aiHostedAction.updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({ id: "z" }) }));
  });

  it("S2-P2-8: a proposal freezes rendered commands and targets, retries, notification and non-secret webhook details", async () => {
    const url = "https://hooks.example.test/private-path?token=private-query";
    const steps: PlaybookStep[] = [commandStep,
      { id: "notice", type: "send_notification", name: "Notify", retry: 1, timeoutSec: 9, config: { recipientUserId: "operator", subject: "Finished", body: "Check the report" } },
      { id: "hook", type: "call_webhook", name: url, retry: 0, timeoutSec: 15, config: { url, method: "POST", headers: { Authorization: "private-header" }, body: "private-body" } }];
    db.playbook.findFirst.mockResolvedValue({ id: "pb", enabled: true, name: "Report", teamId: "team", steps, chainRetry: 2 });
    db.server.findMany.mockResolvedValue([endpoint("node")]);
    const propose = (session: SessionPayload) => createHostedAction({ conversationId: "conv", messageId: "parent", toolCallId: "call", tool: getToolByName("run_playbook")!, args: { playbookId: "pb" }, userId: session.userId, session });
    const proposal = await propose(viewer);
    const review = JSON.parse(proposal.params);
    expect(review).toMatchObject({ reviewChainRetry: 2, reviewSteps: [
      { type: "run_command", command: "echo reviewed", serverIds: ["node"], retry: 2, timeoutSec: 12 },
      { type: "send_notification", recipient: "operator", subject: "Finished", body: "Check the report" },
      { type: "call_webhook", host: "hooks.example.test", method: "POST", hasHeaders: true, hasBody: true }] });
    expect(proposal.params).not.toContain("private-");
    const restricted = { ...viewer, permissions: viewer.permissions!.filter(p => p !== "playbook:read") };
    const reduced = JSON.parse((await propose(restricted)).params);
    expect(reduced.reviewSteps).toHaveLength(3); expect(JSON.stringify(reduced.reviewSteps)).not.toMatch(/echo reviewed|Check the report|example\.test/);
    db.aiHostedAction.findFirst.mockResolvedValue(proposal);
    expect((await getHostedActionLiveStatus("action", restricted))?.action.params).toBe("{}");
  });
});

// Use Python's POSIX shell parser and descriptor test doubles: the actual emitted Linux programs run on Windows too.
const python = process.platform === "win32" ? "python" : "python3";
function pythonCheck(command: string | null, test: string) {
  expect(command).not.toBeNull();
  const result = spawnSync(python, ["-I", "-c", `import json,os,sys,stat,shlex,types\nfrom unittest.mock import patch,Mock\nargs=shlex.split(json.load(sys.stdin))\n${test}`], { input: JSON.stringify(command), encoding: "utf8" });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
}
describe("hosted file descriptor guards", () => {
  it.each(["read_file", "read_logs", "search_files"] as const)("S2-P2-2: %s refuses a multiply-linked descriptor before exposing any bytes", type => {
    const file = "/var/log/fixture.log";
    pythonCheck(buildCommand(type, { filePath: file, logPath: file, path: "/var/log", query: "fixture", tail: 5 }), `
tree="tree" in args
program=args[args.index("tree")+4] if tree else args[3]
info=types.SimpleNamespace(st_mode=stat.S_IFREG,st_nlink=2)
with patch.object(os,"O_NONBLOCK",0,create=True),patch.object(os,"O_NOFOLLOW",0,create=True),patch.object(os,"O_NOCTTY",0,create=True),patch.object(os,"open",return_value=42),patch.object(os,"fstat",return_value=info),patch.object(os,"readlink",return_value="/var/log/fixture.log"),patch.object(os.path,"realpath",return_value="/var/log/fixture.log"),patch.object(os,"close"),patch.object(os,"getcwd",return_value="/var/log"),patch.object(os,"walk",return_value=[(".",[],["fixture.log"])]),patch.object(os,"dup") as dup,patch.object(os,"dup2") as dup2,patch.object(os,"execvp") as run:
    sys.argv=["-c","fixture","*","/var/log"] if tree else ["-c","/var/log/fixture.log","file","tail"]
    try: exec(program,{})
    except SystemExit as e: assert not tree and str(e)=="Unexpected file type"
    else: assert tree
    dup.assert_not_called();dup2.assert_not_called();run.assert_not_called()`);
  });

  it.each(["kept", "digest", "inode", "absent", "restore-delete"])("S2-P2-3: config mutation rechecks the final target (%s), including removal and absent-path creation", state => {
    const id = "cfg_0123456789abcdef0123456789abcdef";
    const command = state === "restore-delete" ? buildCommand("rollback_config", { configPath: "/srv/app.conf", backupId: id, force: true })
      : buildCommand("modify_config", { configPath: "/srv/app.conf", content: "new", changeId: id });
    pythonCheck(command, `
state=${JSON.stringify(state)}
import posixpath
sys.modules.setdefault("fcntl",types.ModuleType("fcntl"))
sys.argv=["-c"]+args[4:];path=sys.argv[2]
def info(ino): return types.SimpleNamespace(st_ino=ino,st_dev=1,st_ctime_ns=1,st_nlink=1,st_mode=0o644,st_uid=0,st_gid=0)
old=info(21);new=info(22);first=(None,None) if state=="absent" else (b"old",old)
last=(b"new",old) if state in ("digest","restore-delete") else (b"old",new) if state=="inode" else first
with patch.object(os,"path",posixpath),patch.object(os,"sep","/"),patch.object(os,"geteuid",return_value=0,create=True),patch.object(os,"O_NOFOLLOW",0,create=True),patch.object(os,"O_NOCTTY",0,create=True),patch.object(os,"O_CLOEXEC",0,create=True):
    ns={};exec(args[3].rsplit("\\ntry:\\n",1)[0],ns)
    reads=Mock(side_effect=[first,last]);ns.update(read_target=reads,odir=lambda d:1,broot=lambda create:2,lock_path=lambda fd,p:3,cdir=lambda *a:4,put_backup=lambda *a:None,wall=lambda *a:None,out=lambda **k:None)
    ns["read_backup"]=lambda d,n:json.dumps(dict(v=1,path=path,mode=420,existed=False)).encode() if n=="meta.json" else b"old"
    with patch.object(os,"open",return_value=5),patch.object(os,"fchmod",create=True),patch.object(os,"fchown",create=True),patch.object(os,"close"),patch.object(os,"fsync"),patch.object(os,"stat",side_effect=FileNotFoundError if state=="absent" else None,return_value=last[1]),patch.object(os,"replace") as replace,patch.object(os,"unlink") as unlink,patch.object(os,"link",side_effect=FileExistsError) as link:
        try: ns["main"]()
        except SystemExit as e: assert state!="kept" and e.code==3
        else: assert state=="kept"
        assert reads.call_count==2
        assert replace.call_count==int(state=="kept") and link.call_count==int(state=="absent")
        assert not any(c.args[0]=="app.conf" for c in unlink.call_args_list)`);
  });
});
