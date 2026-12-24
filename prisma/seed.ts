import { ADMIN_BOOTSTRAP, getInitialAdminPassword } from "@/lib/auth/bootstrap";
import { isInitialAdminPasswordState } from "../src/lib/auth/bootstrap-state";
import { prisma, isUniqueViolation } from "@/lib/db";
import { hashPassword } from "../src/lib/auth/password";
import { tenantStorageBasePath } from "../src/lib/storage/path-utils";
import { syncBuiltinIdentityTemplates } from "../src/lib/auth/identity-template-service";
import { lockUserRow } from "@/lib/auth/user-lock";

function seedLog(message: string) {
  if (process.env.SEED_DEBUG === "1") {
    console.error(`[seed] ${new Date().toISOString()} ${message}`);
  }
}

/** "admin" is the only account role; customer accounts use identity templates. */
async function seedAdminRole() {
  seedLog("seedAdminRole:start");
  const label = { name: "平台管理员", description: "管理全部客户、账号与平台设置" };
  await prisma.role.upsert({ where: { key: "admin" }, update: label, create: { key: "admin", ...label } });
  seedLog("seedAdminRole:done");
}

export async function seedBootstrapAdmin(defaultTeamId: string | null) {
  const username = ADMIN_BOOTSTRAP.username;
  const adminRole = { role: { key: "admin" } };
  const existing = await prisma.user.findUnique({
    where: { username },
    select: {
      id: true, status: true, displayName: true, passwordHash: true, mustChangePassword: true,
      roles: { where: adminRole, select: { roleId: true } }, teamMembership: { select: { teamId: true } },
    },
  });
  if (existing) {
    if (!existing.roles.length || existing.teamMembership) return;
    const pending = isInitialAdminPasswordState(existing);
    if (!pending && existing.displayName === ADMIN_BOOTSTRAP.displayName) return;
    const passwordHash = pending ? await hashPassword(getInitialAdminPassword()) : undefined;
    await prisma.$transaction(async tx => {
      // Read role and membership in the statement after any in-flight demotion releases this row.
      await lockUserRow(tx, existing.id);
      await tx.user.updateMany({
        where: {
          id: existing.id, roles: { some: adminRole }, teamMembership: null,
          ...(pending ? { passwordHash: existing.passwordHash, status: "PENDING_PASSWORD_RESET", mustChangePassword: true } : {}),
        },
        data: { displayName: ADMIN_BOOTSTRAP.displayName, ...(pending ? { passwordHash } : {}) },
      });
    }, { isolationLevel: "ReadCommitted" });
    return;
  }
  const passwordHash = await hashPassword(getInitialAdminPassword());
  // Nested creation binds the grant and preference to this insertion only.
  await prisma.user.upsert({
    where: { username }, update: {},
    create: {
      ...ADMIN_BOOTSTRAP, passwordHash, currentTeamId: defaultTeamId,
      roles: { create: { role: { connect: { key: "admin" } } } },
    },
  }).catch((error: unknown) => {
    if (!isUniqueViolation(error)) throw error;
    // Another seed inserted this username during the nested upsert.
    return prisma.user.findUniqueOrThrow({ where: { username } });
  });
}

/**
 * Fresh installations start with one customer for the platform's own
 * resources, so the administrator has a customer to create resources in.
 * Administrators need no membership; the seed only preselects it.
 */
async function seedDefaultCustomer() {
  const live = await prisma.team.findMany({ where: { deletedAt: null }, select: { id: true, slug: true }, take: 2 });
  if (live.length) return live.length === 1 ? live[0]! : null;
  // An archived default is still the operator's decision, including on a subsequent deployment.
  if (await prisma.team.findFirst({ select: { id: true } })) return null;
  return prisma.team.create({
    data: { slug: "default", name: "平台自用", description: "平台自己的服务器与存储" },
  }).catch(async (error: unknown) => {
    if (!isUniqueViolation(error)) throw error;
    return prisma.team.findUnique({ where: { slug: "default", deletedAt: null }, select: { id: true, slug: true } });
  });
}

async function seedDefaultLocalStorageNode(teamId: string | null) {
  // An existing path may hold real legacy files. Preserve it on every re-seed;
  // only a fresh install receives the isolated customer namespace.
  if (!teamId) return;
  const basePath = tenantStorageBasePath(teamId);
  const existingDefaultNode = await prisma.storageNode.findFirst({
    where: { isDefault: true },
    select: { id: true },
  });
  const shouldBecomeDefault = !existingDefaultNode || existingDefaultNode.id === "node_local_default";
  seedLog("seedDefaultLocalStorageNode:start");
  await prisma.storageNode.upsert({
    where: { id: "node_local_default" },
    // Create-time defaults only (A10-04): every deploy re-ran this seed and
    // reset the node's name, direct-access mode, public URL and TTL that an
    // operator had configured, and re-marked it default.
    update: {},
    create: {
      id: "node_local_default",
      name: "本机默认存储",
      driver: "LOCAL",
      isDefault: shouldBecomeDefault,
      basePath,
      serverId: null,
      host: null,
      port: null,
      username: null,
      directAccessMode: "PROXY",
      publicBaseUrl: null,
      directAccessExpiresSeconds: 300,
      teamId,
    },
  });
  // An unassigned legacy node may contain another customer's files. Only the
  // one-time ownership migration (or an administrator) may release quarantine.
  seedLog("seedDefaultLocalStorageNode:done");
}

function shouldSeedDemoData() {
  return process.env.SEED_DEMO_DATA === "true" || process.env.DEMO_MODE === "true";
}

async function seedDemoData(teamId: string | null) {
  const admin = await prisma.user.findUniqueOrThrow({ where: { username: ADMIN_BOOTSTRAP.username } });

  const server = await prisma.server.upsert({
    where: { id: "srv_demo_local" },
    update: {
      name: "demo-local-vps",
      host: "127.0.0.1",
      port: 22,
      username: "root",
      description: "仅用于本地演示；生产 seed 默认不会创建。",
      tags: ["demo"],
      enabled: false,
      connectionType: "SSH_KEY",
      teamId,
    },
    create: {
      id: "srv_demo_local",
      name: "demo-local-vps",
      host: "127.0.0.1",
      port: 22,
      username: "root",
      description: "仅用于本地演示；生产 seed 默认不会创建。",
      tags: ["demo"],
      enabled: false,
      connectionType: "SSH_KEY",
      teamId,
    },
  });

  await prisma.storageNode.upsert({
    where: { id: "node_demo_local" },
    update: {
      name: "本地演示云盘",
      driver: "LOCAL",
      isDefault: false,
      basePath: "storage/demo",
      serverId: null,
      teamId,
    },
    create: {
      id: "node_demo_local",
      name: "本地演示云盘",
      driver: "LOCAL",
      isDefault: false,
      basePath: "storage/demo",
      serverId: null,
      teamId,
    },
  });

  await prisma.commandRequest.upsert({
    where: { id: "cmd_demo_check_disk" },
    update: {
      title: "Demo: check disk usage",
      command: "df -h",
      reason: "本地演示命令；生产 seed 默认不会创建。",
      initiatedByType: "USER",
      requesterId: admin.id,
      teamId,
    },
    create: {
      id: "cmd_demo_check_disk",
      title: "Demo: check disk usage",
      command: "df -h",
      reason: "本地演示命令；生产 seed 默认不会创建。",
      initiatedByType: "USER",
      origin: "USER_UI",
      requesterId: admin.id,
      teamId,
      targets: {
        create: {
          serverId: server.id,
          status: "PENDING_APPROVAL",
        },
      },
    },
  });
}

export async function seedDatabase() {
  seedLog("seedDatabase:start");
  if (process.env.NODE_ENV === "production") {
    const demoFlags = ["SEED_DEMO_DATA", "DEMO_MODE", "ENABLE_DEMO_FALLBACK", "AUTH_DEMO_FALLBACK", "SERVER_DEMO_FALLBACK", "STORAGE_DEMO_FALLBACK", "COMMAND_DEMO_FALLBACK"];
    for (const flag of demoFlags) {
      if (process.env[flag]?.trim().toLowerCase() === "true") {
        throw new Error(`${flag}=true is forbidden when NODE_ENV=production`);
      }
    }
  }

  await seedAdminRole();
  const customer = await seedDefaultCustomer();
  const defaultTeamId = customer?.id ?? null;
  // Also completes an interrupted first install that created the default customer before its admin.
  await seedBootstrapAdmin(customer?.slug === "default" ? customer.id : null);
  await syncBuiltinIdentityTemplates();
  await seedDefaultLocalStorageNode(defaultTeamId);
  if (shouldSeedDemoData()) {
    seedLog("seedDemoData:start");
    await seedDemoData(defaultTeamId);
    seedLog("seedDemoData:done");
  }
  seedLog("seedDatabase:done");
}

if (process.env.NODE_ENV !== "test") {
  seedDatabase()
    .then(async () => {
      await prisma.$disconnect();
      process.exit(0);
    })
    .catch(async (error) => {
      console.error(error);
      await prisma.$disconnect();
      process.exit(1);
    });
}
