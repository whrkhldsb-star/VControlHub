import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../route";
import { encodeExpectedTeam, EXPECTED_TEAM_HEADER } from "@/lib/http/expected-team";

const { authorize, audit } = vi.hoisted(() => ({
  authorize: vi.fn<(...args: any[]) => any>(async () => ({ session: { userId: "approver_1", roles: ["admin"], currentTeamId: null } })),
  audit: vi.fn(),
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: authorize }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit }));
const reviewCommandRequest = vi.fn();
// Requests that take their own risk acknowledgement and so are never batch-approved.
const listRequestsRequiringIndividualReview = vi.fn(async (..._args: unknown[]) => new Set<string>());
vi.mock("@/lib/command/service", () => ({
  reviewCommandRequest: (...args: unknown[]) => reviewCommandRequest(...args),
  listRequestsRequiringIndividualReview: (...args: unknown[]) => listRequestsRequiringIndividualReview(...args),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));


function send(body: object, teamId: string | null = null) {
  return POST(new Request("http://local/api/commands/review", {
    method: "POST", body: JSON.stringify(body),
    headers: { cookie: "vps-locale=zh", [EXPECTED_TEAM_HEADER]: encodeExpectedTeam(teamId) },
  }));
}

async function batchReview(commandRequestIds: string[], decision = "approve", comment = "") {
  return (await send({ commandRequestIds, decision, comment })).json();
}

describe("POST /api/commands/review", () => {
  beforeEach(() => {
    reviewCommandRequest.mockReset();
    reviewCommandRequest.mockResolvedValue(undefined);
  });
  afterEach(() => vi.clearAllMocks());

  it("checks revocation and stale customer selection before reviewing anything", async () => {
    authorize.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await send({ commandRequestId: "req", decision: "approve" })).status).toBe(403);
    expect(authorize).toHaveBeenCalledWith("command:approve");
    expect((await send({ commandRequestIds: ["req"], decision: "approve" }, "other")).status).toBe(409);
    expect(reviewCommandRequest).not.toHaveBeenCalled();
    expect(listRequestsRequiringIndividualReview).not.toHaveBeenCalled();
  });

  it("requires a decision, a non-empty selection, and at most 100 unique ids", async () => {
    for (const selection of [{ commandRequestId: "req" }, { commandRequestIds: ["req"] }]) {
      expect((await (await send(selection)).json()).error).toContain("没有收到审批决定");
    }
    expect((await batchReview(["req"], "maybe")).error).toContain("没有收到审批决定");
    expect((await batchReview([])).error).toBe("未选中任何待审批请求");
    expect((await batchReview(["", " "])).error).toBe("未选中任何待审批请求");
    expect((await batchReview(Array.from({ length: 101 }, (_, i) => String(i)))).error).toBeTruthy();
    expect(reviewCommandRequest).not.toHaveBeenCalled();
  });

  it("approves all selected requests and returns aggregate success", async () => {
    const result = await batchReview(["req_1", "req_2", "req_3"], "approve", "批量通过");
    expect(reviewCommandRequest).toHaveBeenCalledTimes(3);
    expect(reviewCommandRequest).toHaveBeenCalledWith(
      {
        commandRequestId: "req_1",
        approverId: "approver_1",
        approved: true,
        comment: "批量通过",
      },
      expect.objectContaining({ userId: "approver_1" }),
    );
    expect(result.success).toBe("已批准 3 条命令请求。");
    expect(result.error).toBeUndefined();
    expect(result.results).toEqual({
      req_1: "ok",
      req_2: "ok",
      req_3: "ok",
    });
  });

  it("deduplicates repeated ids", async () => {
    const receipt = await batchReview(["req_1", "req_1", "req_2"]);
    const reviewedIds = reviewCommandRequest.mock.calls.map(([request]) => request.commandRequestId);
    expect(reviewedIds.sort()).toEqual(["req_1", "req_2"]);
    expect(receipt.results).toEqual({ req_1: "ok", req_2: "ok" });
    expect(receipt.success).toBe("已批准 2 条命令请求。");
  });


  it("collects per-id failures without blocking the rest", async () => {
    reviewCommandRequest
      .mockResolvedValueOnce(undefined) // req_1 ok
      .mockRejectedValueOnce(new Error("已被其他审批人处理")) // req_2 fail
      .mockResolvedValueOnce(undefined); // req_3 ok

    const result = await batchReview(["req_1", "req_2", "req_3"]);

    expect(result.success).toBe("部分成功：2 条批准成功，1 条失败。");
    expect(result.results).toEqual({
      req_1: "ok",
      req_2: "已被其他审批人处理",
      req_3: "ok",
    });
  });

  it("reports total failure when every id fails", async () => {
    reviewCommandRequest.mockRejectedValue(new Error("权限不足"));
    const result = await batchReview(["a", "b"], "reject");
    expect(result.error).toBe("批量拒绝失败：2 条全部失败。");
    expect(result.success).toBeUndefined();
  });

  it("leaves critical, denylisted and protected-config requests out of a batch approval, and says which", async () => {
    listRequestsRequiringIndividualReview.mockResolvedValueOnce(new Set(["req_critical"]));
    const mixed = await batchReview(["req_1", "req_critical"]);
    expect(reviewCommandRequest).toHaveBeenCalledTimes(1);
    expect(reviewCommandRequest).toHaveBeenCalledWith(expect.objectContaining({ commandRequestId: "req_1" }), expect.anything());
    expect(mixed.results?.req_1).toBe("ok");
    expect(mixed.results?.req_critical).toContain("req_critical");
    expect(mixed.results?.req_critical).toContain("单独审批");

    reviewCommandRequest.mockClear();
    listRequestsRequiringIndividualReview.mockResolvedValueOnce(new Set(["req_critical"]));
    const only = await batchReview(["req_critical"]);
    expect(reviewCommandRequest).not.toHaveBeenCalled();
    expect(only.success).toBeUndefined();
    expect(only.error).toContain("单独审批");

    // Rejecting needs no acknowledgement: a batch may reject them, and does not ask which they are.
    listRequestsRequiringIndividualReview.mockClear();
    await batchReview(["req_critical"], "reject");
    expect(listRequestsRequiringIndividualReview).not.toHaveBeenCalled();
    expect(reviewCommandRequest).toHaveBeenCalledWith(expect.objectContaining({ commandRequestId: "req_critical", approved: false }), expect.anything());
  });

  it("the single review sends the reviewer's acknowledgement to the service", async () => {
    const input = { decision: "approve", commandRequestId: "req_critical" };
    expect((await send({ ...input, acknowledgeCritical: true })).status).toBe(200);
    expect(audit).toHaveBeenCalledWith("approver_1", "command.approve", expect.objectContaining({ riskAcknowledged: true }), undefined, null);
    expect(reviewCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({ commandRequestId: "req_critical", approved: true, acknowledgeCritical: true, acknowledgeRisk: true }),
      expect.anything(),
    );
    reviewCommandRequest.mockClear();
    await send(input);
    expect(reviewCommandRequest.mock.calls[0]![0]).not.toHaveProperty("acknowledgeRisk");
  });

  it("forwards approved=false for reject decision", async () => {
    await batchReview(["x"], "reject");
    expect(reviewCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({ approved: false }),
      expect.objectContaining({ userId: "approver_1" }),
    );
  });
});
