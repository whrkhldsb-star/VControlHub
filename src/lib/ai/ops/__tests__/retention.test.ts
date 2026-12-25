import { Prisma } from "@prisma/client";
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { planJobCleanup, pruneReviewedJobs } from "../retention";

vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: vi.fn(), $executeRaw: vi.fn() } }));

const cutoff = new Date("2026-10-31T00:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
});

it("ranks completed jobs per type and team in both the plan and the reviewed deletion", async () => {
  const read = vi.mocked(prisma.$queryRaw);
  const remove = vi.mocked(prisma.$executeRaw);
  read.mockResolvedValueOnce([{ id: "reviewed", excess: BigInt(1001) }]);
  remove.mockResolvedValueOnce(1);

  const plan = await planJobCleanup(cutoff);
  expect(plan).toEqual({ count: 1001, cutoff: cutoff.toISOString(), ids: ["reviewed"] });
  expect(await pruneReviewedJobs(prisma, plan)).toBe(1);

  for (const [strings, ...bindings] of [read.mock.calls[0]!, remove.mock.calls[0]!]) {
    const query = Prisma.sql(strings as TemplateStringsArray, ...bindings);
    expect(query.sql).toContain('PARTITION BY type, "teamId" ORDER BY "updatedAt" DESC, id DESC');
    expect(query.values).toContainEqual(cutoff);
  }
});

it("retains the full excess count in a cleanup plan", async () => {
  vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: "reviewed", excess: BigInt("9007199254740993") }]);
  expect((await planJobCleanup(cutoff)).count).toBe("9007199254740993");
});

it("skips deletion for an empty review even if the plan counted excess jobs", async () => {
  const scope = { cutoff: cutoff.toISOString(), ids: [] };
  expect(await pruneReviewedJobs(prisma, scope)).toBe(0);
  expect(prisma.$executeRaw).not.toHaveBeenCalled();
});
