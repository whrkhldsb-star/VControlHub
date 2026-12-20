// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { createSnippet, deleteSnippet, getSnippet, listSnippets, updateSnippet, type SnippetViewer } from "../service";

/**
 * Who reads and changes which snippet, as one table: every kind of viewer against every kind of snippet.
 * A wrong cell is one customer reading another's snippet, so each viewer lists exactly the rows it may see.
 *
 * Rows carry their scope twice, in the columns and in the id prefix that server-generated ids used to have
 * ("sn-platform-…", "sn-team-<sha256 of the customer id>-…"): ids never change, so both forms stay in the table.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("snippet visibility by scope, customer and author", () => {
  const run = `scope-${randomUUID().slice(0, 8)}`;
  const id = (name: string) => `${run}-${name}`;
  const team = { a: id("team-a"), b: id("team-b"), archived: id("team-archived"), gone: id("team-gone") };
  const user = {
    admin: id("admin"), exAdmin: id("ex-admin"), author: id("author-a"), colleague: id("colleague-a"),
    moved: id("moved"), memberB: id("member-b"), memberArchived: id("member-archived"),
  };

  const platform = { scope: "PLATFORM", teamId: null, idPrefix: "sn-platform-" } as const;
  const unscoped = { scope: "UNSCOPED", teamId: null, idPrefix: "" } as const;
  const customer = (teamId: string, rowExists = true) => ({
    scope: "CUSTOMER", teamId: rowExists ? teamId : null,
    idPrefix: `sn-team-${createHash("sha256").update(teamId).digest("hex")}-`,
  } as const);

  // name: [owner scope, author, "visible only to me"]
  const SNIPPETS = {
    platformShared: [platform, user.admin, false],
    platformPrivate: [platform, user.admin, true],
    // Written while its author was a platform administrator.
    platformSharedExAdmin: [platform, user.exAdmin, false],
    platformPrivateExAdmin: [platform, user.exAdmin, true],
    aSharedByMember: [customer(team.a), user.author, false],
    aSharedByAdmin: [customer(team.a), user.admin, false],
    aSharedByExAdmin: [customer(team.a), user.exAdmin, false],
    aPrivate: [customer(team.a), user.author, true],
    // Written in A before its author was moved to B.
    aSharedByMoved: [customer(team.a), user.moved, false],
    aPrivateByMoved: [customer(team.a), user.moved, true],
    bShared: [customer(team.b), user.memberB, false],
    archivedShared: [customer(team.archived), user.memberArchived, false],
    archivedPrivateByAdmin: [customer(team.archived), user.admin, true],
    // Its customer row no longer exists.
    goneCustomerShared: [customer(team.gone, false), user.author, false],
    unscopedShared: [unscoped, user.author, false],
    unscopedPrivate: [unscoped, user.author, true],
  } as const;
  type Name = keyof typeof SNIPPETS;
  const names = Object.keys(SNIPPETS) as Name[];
  const rowOf = (name: Name) => {
    const [{ idPrefix, ...owner }, createdBy, isPrivate] = SNIPPETS[name];
    return { id: `${idPrefix}${run}-${name}`, ...owner, title: `${run} ${name}`, content: name, createdBy, isPrivate };
  };

  type Actor = SnippetViewer & { canManageAll?: boolean };
  const actor = (userId: string, currentTeamId: string | null, admin = false, canManageAll = false): Actor =>
    ({ userId, currentTeamId, platformAdmin: admin, canManageAll });

  /** `lists` is what the list shows; `reaches` (the same rows unless given) is what opens, updates and deletes by id. */
  const VIEWERS: Array<{ who: string; as: Actor; lists: Name[]; reaches?: Name[] }> = [
    {
      who: "an administrator viewing all customers",
      as: actor(user.admin, null, true),
      lists: ["platformShared", "platformPrivate", "platformSharedExAdmin", "aSharedByMember", "aSharedByAdmin", "aSharedByExAdmin",
        "aSharedByMoved", "bShared", "goneCustomerShared", "unscopedShared"],
    },
    {
      who: "an administrator viewing all customers with the management override",
      as: actor(user.admin, null, true, true),
      lists: ["platformShared", "platformPrivate", "platformSharedExAdmin", "aSharedByMember", "aSharedByAdmin", "aSharedByExAdmin",
        "aSharedByMoved", "bShared", "goneCustomerShared", "unscopedShared"],
      reaches: names,
    },
    {
      who: "an administrator with customer A selected (the override does not widen it)",
      as: actor(user.admin, team.a, true, true),
      lists: ["platformShared", "platformPrivate", "aSharedByMember", "aSharedByAdmin"],
    },
    {
      who: "an administrator with the archived customer selected",
      as: actor(user.admin, team.archived, true, true),
      lists: ["platformShared", "platformPrivate"],
    },
    {
      who: "the author, a member of A",
      as: actor(user.author, team.a),
      lists: ["platformShared", "aSharedByMember", "aSharedByAdmin", "aPrivate", "unscopedShared", "unscopedPrivate"],
    },
    { who: "another member of A", as: actor(user.colleague, team.a), lists: ["platformShared", "aSharedByMember", "aSharedByAdmin"] },
    { who: "a member of B", as: actor(user.memberB, team.b), lists: ["platformShared", "bShared"] },
    { who: "an author who was moved from A to B", as: actor(user.moved, team.b), lists: ["platformShared", "bShared"] },
    { who: "an author who lost the administrator role", as: actor(user.exAdmin, null), lists: ["platformShared"] },
    { who: "a member of the archived customer", as: actor(user.memberArchived, team.archived), lists: ["platformShared"] },
  ];

  // Every test starts from the full table, whatever an earlier one deleted or edited.
  beforeEach(async () => {
    await prisma.snippet.createMany({ data: names.map(rowOf), skipDuplicates: true });
    await prisma.snippet.updateMany({ where: { id: { in: names.map((name) => rowOf(name).id) } }, data: { description: null } });
  });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    const adminRole = await prisma.role.upsert({ where: { key: "admin" }, update: {}, create: { key: "admin", name: "admin" } });
    await prisma.identityTemplate.create({ data: { id: id("template"), name: run, permissions: ["snippet:manage"] } });
    await prisma.team.createMany({ data: [team.a, team.b].map((teamId) => ({ id: teamId, slug: teamId, name: teamId })) });
    await prisma.team.create({ data: { id: team.archived, slug: team.archived, name: team.archived, deletedAt: new Date("2026-10-01T00:00:00Z") } });
    const account = (userId: string, teamId: string | null) => prisma.user.create({ data: {
      id: userId, username: userId, passwordHash: "x", currentTeamId: teamId,
      ...(teamId ? { teamMembership: { create: { teamId, identityTemplateId: id("template") } } } : {}),
      ...(userId === user.admin ? { roles: { create: { roleId: adminRole.id } } } : {}),
    } });
    await account(user.admin, null);
    await account(user.exAdmin, null);
    await account(user.author, team.a);
    await account(user.colleague, team.a);
    await account(user.moved, team.b);
    await account(user.memberB, team.b);
    await account(user.memberArchived, team.archived);
  });

  afterAll(async () => {
    await prisma.snippet.deleteMany({ where: { title: { startsWith: run } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(user) } } });
    await prisma.team.deleteMany({ where: { id: { in: Object.values(team) } } });
    await prisma.identityTemplate.deleteMany({ where: { id: id("template") } });
    await prisma.$disconnect();
  });

  describe.each(VIEWERS)("$who", ({ as, lists, reaches = lists }) => {
    const mayChange = (name: Name) => reaches.includes(name) && (as.canManageAll === true || SNIPPETS[name][1] === as.userId);

    it("lists exactly the snippets it may see", async () => {
      const listed = (await listSnippets({ viewer: as, q: run })).map((row) => row.title.replace(`${run} `, ""));
      expect(listed.sort()).toEqual([...lists].sort());
    });

    it("opens by id exactly the snippets it reaches", async () => {
      const opened: string[] = [];
      for (const name of names) {
        const row = rowOf(name);
        const result = await getSnippet(row.id, as).catch((error: { status?: number }) => error);
        if ("id" in result) opened.push(name);
        else expect(result, name).toMatchObject({ status: 404 });
      }
      expect(opened).toEqual(names.filter((name) => reaches.includes(name)));
    });

    it("updates only its own reachable snippets, and never their scope or customer", async () => {
      for (const name of names) {
        const row = rowOf(name);
        // Scope and customer are not editable fields: an update that names them changes neither.
        const attempt = updateSnippet(row.id, { description: "edited", scope: "PLATFORM", teamId: team.b } as never, as);
        if (mayChange(name)) await expect(attempt, name).resolves.toMatchObject({ description: "edited" });
        else await expect(attempt, name).rejects.toMatchObject({ status: reaches.includes(name) ? 403 : 404 });
        expect(await prisma.snippet.findUniqueOrThrow({ where: { id: row.id } }), name).toMatchObject({
          scope: row.scope, teamId: row.teamId, description: mayChange(name) ? "edited" : null,
        });
      }
    });

    it("deletes only its own reachable snippets", async () => {
      for (const name of names) {
        const row = rowOf(name);
        const attempt = deleteSnippet(row.id, as);
        if (mayChange(name)) await expect(attempt, name).resolves.toMatchObject({ id: row.id });
        else await expect(attempt, name).rejects.toMatchObject({ status: reaches.includes(name) ? 403 : 404 });
        expect(await prisma.snippet.count({ where: { id: row.id } }), name).toBe(mayChange(name) ? 0 : 1);
      }
    });
  });

  it("reads the owner from the columns, whatever the id starts with", async () => {
    // Ids written before the columns existed start with their scope; an id that disagrees with the columns is ignored.
    const [owner, , isPrivate] = SNIPPETS.bShared;
    const misleading = [`sn-platform-${run}-in-b`, `${customer(team.a).idPrefix}${run}-in-b`];
    await prisma.snippet.createMany({ data: misleading.map((snippetId) => (
      { id: snippetId, scope: owner.scope, teamId: owner.teamId, title: `${run} in B`, content: "b", createdBy: user.memberB, isPrivate }
    )) });
    try {
      for (const snippetId of misleading) {
        await expect(getSnippet(snippetId, actor(user.memberB, team.b)), snippetId).resolves.toMatchObject({ id: snippetId });
        for (const outsider of [actor(user.colleague, team.a), actor(user.author, team.a), actor(user.admin, team.a, true, true), actor(user.exAdmin, null)]) {
          await expect(getSnippet(snippetId, outsider), snippetId).rejects.toMatchObject({ status: 404 });
        }
      }
    } finally {
      await prisma.snippet.deleteMany({ where: { id: { in: misleading } } });
    }
  });

  it("has the database refuse a customer on a snippet that is not a customer's", async (context) => {
    // CHECK constraints come only from migrations: a schema pushed from the Prisma model has none.
    const migrated = await prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_constraint WHERE conname = 'snippets_customer_scope_check'`;
    if (!migrated.length) context.skip();
    for (const scope of ["PLATFORM", "UNSCOPED"] as const) {
      const wrong = prisma.snippet.create({ data: { title: `${run} wrong owner`, content: "x", scope, teamId: team.a } });
      await expect(wrong, scope).rejects.toThrow(/snippets_customer_scope_check/);
    }
  });

  describe("a new snippet belongs to where it was created", () => {
    const created: string[] = [];
    const create = async (title: string, viewer?: SnippetViewer) => {
      const row = await createSnippet({ title: `${run} new ${title}`, content: title, createdBy: user.author }, viewer);
      created.push(row.id);
      return row.id;
    };
    const opens = async (snippetId: string, as: Actor) => getSnippet(snippetId, as).then(() => true, () => false);
    afterAll(async () => { await prisma.snippet.deleteMany({ where: { id: { in: created } } }); });

    it("to the selected customer, whoever creates it", async () => {
      for (const author of [actor(user.author, team.a), actor(user.admin, team.a, true)]) {
        const snippetId = await create("in A", author);
        expect(await opens(snippetId, actor(user.colleague, team.a))).toBe(true);
        expect(await opens(snippetId, actor(user.memberB, team.b))).toBe(false);
        expect(await opens(snippetId, actor(user.exAdmin, null))).toBe(false);
      }
    });

    it("to the platform when an administrator has no customer selected", async () => {
      const snippetId = await create("platform", actor(user.admin, null, true));
      for (const reader of [actor(user.colleague, team.a), actor(user.memberB, team.b), actor(user.exAdmin, null)]) {
        expect(await opens(snippetId, reader)).toBe(true);
      }
    });

    it("to no scope when its creator has neither a customer nor the administrator role, or there is no viewer", async () => {
      for (const snippetId of [await create("no customer", actor(user.author, null)), await create("internal")]) {
        expect(await opens(snippetId, actor(user.author, team.a))).toBe(true);
        expect(await opens(snippetId, actor(user.colleague, team.a))).toBe(false);
        expect(await opens(snippetId, actor(user.admin, team.a, true, true))).toBe(false);
        expect(await opens(snippetId, actor(user.admin, null, true))).toBe(true);
      }
    });
  });
});
