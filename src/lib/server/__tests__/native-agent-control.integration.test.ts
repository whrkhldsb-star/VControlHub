// @vitest-environment node
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/agent/v1/poll/route";
import { prisma } from "@/lib/db";
import { shellQuote } from "@/lib/shell-quote";
import contract from "../../../../agent-files/internal/control/testdata/poll-v1.json";
import { buildUnifiedAgentConfig, issueServerAgentToken } from "../agent-service";
import { startNativeAgentHub } from "./native-agent-hub";

type Poll = {
  bytes: number;
  receivedAt: number;
  respondedAt: number;
  request: {
    stopping?: boolean;
    heartbeatJobId?: string;
    result?: { jobId: string; stdout: string; stderr: string; exitCode: number };
  };
  response: { status: number; reply: unknown };
};

const binary = process.env.VCH_TEST_CONTROL_AGENT;
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1" || !binary)("native Agent control channel", () => {
  let fixture: Awaited<ReturnType<typeof startNativeAgentHub>>;
  let serverId: string, config: string, stateDir: string;
  let disconnectOnResult = false;
  const polls: Poll[] = [];

  beforeEach(async () => {
    serverId = `control-${randomUUID()}`;
    polls.length = 0;
    disconnectOnResult = false;
    fixture = await startNativeAgentHub(serverId, {
      path: "/api/agent/v1/poll",
      post: POST,
      observe(body, raw, status, receivedAt) {
        const request = JSON.parse(body);
        polls.push({
          receivedAt, respondedAt: Date.now(), bytes: Buffer.byteLength(body),
          request, response: { status, reply: JSON.parse(raw) },
        });
        if (disconnectOnResult && request.result) {
          disconnectOnResult = false;
          return "disconnect";
        }
      },
    });
    stateDir = join(fixture.dir, "state");
    const token = await issueServerAgentToken(serverId);
    config = buildUnifiedAgentConfig({ hub: fixture.hub, control: { token }, stateDir });
  }, 60_000);

  afterEach(async () => {
    await fixture?.close();
  }, 30_000);

  async function enqueue(source: string) {
    const script = join(fixture.dir, `${randomUUID()}.cjs`);
    await writeFile(script, source);
    const command = process.platform === "win32"
      ? `"${process.execPath}" "${script}"`
      : `exec ${shellQuote(process.execPath)} ${shellQuote(script)}`;
    return prisma.serverAgentJob.create({ data: { serverId, command, timeoutMs: contract.slowJob.reply.job.timeoutMs } });
  }

  const job = (id: string) => prisma.serverAgentJob.findUniqueOrThrow({ where: { id } });

  async function pendingReceipt() {
    const pending = (await readdir(stateDir, { recursive: true })).find(path => basename(path) === "pending.json");
    expect(pending).toBeDefined();
    return join(stateDir, pending!);
  }

  async function startWorking() {
    const { id, command } = await enqueue(`
      const fs = require("node:fs");
      const watcher = fs.watch(__dirname, () => {
        if (fs.existsSync(__dirname + "/finish")) watcher.close();
      });
      fs.writeFileSync(__dirname + "/running", "started");
    `);
    const agent = await fixture.start(binary!, config);
    await agent.waitFor("command to start", () => existsSync(join(fixture.dir, "running")));
    // Only the job id and the path of the local command vary between runs.
    const { status, reply } = contract.slowJob;
    expect(polls[0]?.response).toEqual({ status, reply: { ...reply, job: { ...reply.job, id, command } } });
    return { id, agent, journal: await pendingReceipt() };
  }

  it("replays a committed result after losing its reply and restarting, without running the command twice", async () => {
    const stdout = '收到 "ok" <&> 😀\n';
    const stderr = "one\\two\n";
    const { id, command, timeoutMs } = await enqueue(`
      require("node:fs").appendFileSync(__dirname + "/runs", "x");
      process.stdout.write(${JSON.stringify(stdout + "\0")});
      process.stderr.write(${JSON.stringify(stderr)});
    `);
    disconnectOnResult = true;
    const first = await fixture.start(binary!, config);
    await first.waitFor("first result POST", () => polls.some(poll => !!poll.request.result));
    await first.closed;
    expect(polls[0]).toMatchObject({
      request: { version: expect.stringMatching(/^vch-agent\//), capabilities: expect.arrayContaining(["metrics", "command"]) },
      response: { status: 200, reply: { pollAfterMs: 0, job: { id, command, timeoutMs } } },
    });
    const result = { jobId: id, exitCode: 0, stdout, stderr };
    expect(polls.find(poll => poll.request.result)).toMatchObject({
      request: { result }, response: { status: 200, reply: { job: null } },
    });
    const committed = await job(id);
    expect(committed).toMatchObject({ status: "COMPLETED", exitCode: 0, stdout, stderr, completedAt: expect.any(Date) });
    const journal = await pendingReceipt();
    expect(JSON.parse(await readFile(journal, "utf8"))).toMatchObject({ id, result });

    const replay = polls.length;
    const restarted = await fixture.start(binary!, config);
    await restarted.waitFor("normal polling after replay", () => polls.length >= replay + 2);
    expect(polls[replay]?.request).toMatchObject({ stopping: true, result });
    expect(polls[replay]?.response).toEqual(contract.stopping);
    expect(polls[replay + 1]?.request.result).toBeUndefined();
    expect(polls[replay + 1]?.request.stopping).toBeFalsy();
    expect(existsSync(journal)).toBe(false);
    expect(await job(id)).toEqual(committed);
    expect(await readFile(join(fixture.dir, "runs"), "utf8")).toBe("x");
  }, 150_000);

  it("fits escaped stderr and a whole UTF-8 prefix of stdout into one accepted result", async () => {
    // The two unescaped streams fit. JSON newline escapes push the receipt past the request ceiling.
    const { id } = await enqueue(`
      process.stdout.write("😀".repeat(${contract.stdoutBytes / 4 + 1}));
      process.stderr.write("\\n".repeat(${contract.stderrBytes + 1}));
    `);
    const agent = await fixture.start(binary!, config);
    await agent.waitFor("bounded result POST", () => polls.some(poll => !!poll.request.result));
    const receipt = polls.find(poll => poll.request.result)!;
    expect(receipt.bytes).toBeLessThanOrEqual(contract.requestBytes);
    expect(receipt.response.status).toBe(200);
    const saved = await job(id);
    expect(saved.status).toBe("COMPLETED");
    expect(saved.stderr?.length).toBe(contract.stderrBytes);
    expect(saved.stderr?.trim()).toBe("");
    expect(saved.stdout?.startsWith("😀")).toBe(true);
    expect(saved.stdout?.endsWith("😀")).toBe(true);
    expect(saved.stdout?.includes("\uFFFD")).toBe(false);
    expect(Buffer.byteLength(saved.stdout!)).toBeLessThan(contract.stdoutBytes);
  }, 90_000);

  it("renews a slow command beyond the initial lease and stops it on the next cancellation heartbeat", async () => {
    const { id, agent, journal } = await startWorking();
    const claim = await job(id);
    expect(claim.status).toBe("CLAIMED");
    expect(claim.leaseExpiresAt!.getTime() - claim.claimedAt!.getTime()).toBe(contract.leaseSeconds * 1000);

    await agent.waitFor("lease renewal", () => polls.length >= 2);
    const renewal = polls[1]!;
    expect(renewal.request.heartbeatJobId).toBe(id);
    expect(renewal.response).toEqual(contract.renewed);
    const renewed = await job(id);
    expect(renewed.leaseExpiresAt!.getTime()).toBeGreaterThan(claim.leaseExpiresAt!.getTime());
    // The hub sets expiry during this POST. Bound that instant without assuming a response latency.
    const renewedAt = renewed.leaseExpiresAt!.getTime() - contract.leaseSeconds * 1000;
    expect(renewedAt).toBeGreaterThanOrEqual(renewal.receivedAt);
    expect(renewedAt).toBeLessThanOrEqual(renewal.respondedAt);
    await prisma.serverAgentJob.update({
      where: { id, status: "CLAIMED" },
      data: { status: "CANCELLED", completedAt: null, leaseExpiresAt: null },
    });
    await agent.waitFor("cancellation heartbeat", () => polls.length >= 3);
    expect(polls[2]?.request.heartbeatJobId).toBe(id);
    expect(polls[2]?.response).toEqual(contract.cancelled);
    await agent.waitFor("cancellation receipt", () => polls.length >= 4 && !existsSync(journal));
    expect(polls[3]?.request.result).toMatchObject({ jobId: id, exitCode: 130 });
    expect(await job(id)).toMatchObject({ status: "CANCELLED", completedAt: expect.any(Date), exitCode: 130 });
  }, 240_000);

  // Node terminates a Windows process forcibly for SIGTERM. The PostgreSQL gate runs on Linux.
  it.skipIf(process.platform === "win32")("flushes the interrupted command on service stop and leaves queued work unclaimed", async () => {
    const { id, agent, journal } = await startWorking();
    const queued = await enqueue("process.exit(0)");
    agent.child.kill("SIGTERM");
    await agent.closed;
    expect(agent.child.exitCode, agent.diagnostics()).toBe(0);
    const receipt = polls.find(poll => poll.request.result);
    expect(receipt?.request).toMatchObject({ stopping: true, result: { jobId: id, exitCode: 143 } });
    expect(receipt?.response).toEqual(contract.stopping);
    expect(existsSync(journal)).toBe(false);
    expect(await job(id)).toMatchObject({ status: "FAILED", completedAt: expect.any(Date), exitCode: 143 });
    expect(await job(queued.id)).toMatchObject({ status: "PENDING", claimedAt: null });
  }, 120_000);

  it("accepts a result but suspends claims when the server is disabled during execution", async () => {
    const { id, agent, journal } = await startWorking();
    await prisma.server.update({ where: { id: serverId }, data: { enabled: false } });
    const queued = await enqueue("process.exit(0)");
    await writeFile(join(fixture.dir, "finish"), "");
    await agent.waitFor("suspended result acknowledgement", () => !existsSync(journal));
    const receipt = polls.find(poll => poll.request.result);
    expect(receipt?.request.result).toMatchObject({ jobId: id, exitCode: 0 });
    expect(receipt?.response).toEqual(contract.disabled);
    expect(await job(id)).toMatchObject({ status: "COMPLETED", exitCode: 0, completedAt: expect.any(Date) });
    expect(await job(queued.id)).toMatchObject({ status: "PENDING", claimedAt: null });
  }, 150_000);

  it("keeps a result the hub refuses after the credential changed, and takes no work with the old one", async () => {
    const { id, agent, journal } = await startWorking();
    await issueServerAgentToken(serverId);
    const queued = await enqueue("process.exit(0)");
    await writeFile(join(fixture.dir, "finish"), "");
    await agent.waitFor("the refusal", () => agent.diagnostics().includes("retrying in 1m0s"));
    const receipt = polls.at(-1);
    expect(receipt?.request.result).toMatchObject({ jobId: id, exitCode: 0 });
    expect(receipt?.response).toEqual(contract.revoked);
    // It hands the result in once a hub accepts the credential again: a restored database may hold the old one.
    expect(JSON.parse(await readFile(journal, "utf8")).result).toEqual(receipt?.request.result);
    expect(await job(id)).toMatchObject({ status: "CANCELLED", completedAt: null });
    expect(await job(queued.id)).toMatchObject({ status: "PENDING", claimedAt: null });
  }, 120_000);
});
