import { hashPassword } from "@/lib/auth/password";
import { PrismaClient } from "@prisma/client";
import { createPrismaPgAdapter } from "@/lib/db/pg-adapter";

/**
 * Reset the platform administrator's password:
 *
 *   npm run admin:reset-password -- '<new password, 8-128 characters>'
 *
 * There is deliberately no default: a fixed password written in the source would be known to anyone who
 * reads the repository. The account must change the password at its next sign-in.
 */
async function readPasswordFromStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let data = "";
  for await (const chunk of process.stdin) data += String(chunk);
  return data.replace(/\r?\n$/, "");
}

async function resetPassword() {
  // argv is visible in `ps` and shell history (A10-09): prefer ADMIN_NEW_PASSWORD or a piped stdin line.
  const fromArgv = process.argv[2];
  if (fromArgv) console.warn("Passing the password as an argument exposes it to `ps` and shell history; prefer ADMIN_NEW_PASSWORD=... or piping it on stdin.");
  const nextPassword = fromArgv || process.env.ADMIN_NEW_PASSWORD || (await readPasswordFromStdin());
  if (!nextPassword || nextPassword.length < 8 || nextPassword.length > 128) {
    console.error("Usage: ADMIN_NEW_PASSWORD='<new password, 8-128 characters>' npm run admin:reset-password   (or pipe the password on stdin)");
    process.exitCode = 2;
    return;
  }
  const adapter = createPrismaPgAdapter(process.env.DATABASE_URL!);
  const prisma = new PrismaClient({ adapter });
  try {
    const hash = await hashPassword(nextPassword);
    await prisma.$transaction(async tx => {
      const [account] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE username = 'admin' FOR UPDATE`;
      if (!account) throw new Error("Administrator account not found");
      const { count } = await tx.user.updateMany({
        where: { id: account.id, username: "admin", status: { not: "DISABLED" }, roles: { some: { role: { key: "admin" } } }, teamMembership: null },
        data: {
          passwordHash: hash,
          mustChangePassword: true,
          // A recovery is not a fresh bootstrap. Reseeding must leave it alone.
          status: "ACTIVE",
          sessionEpoch: { increment: 1 },
        },
      });
      if (count !== 1) throw new Error("No enabled platform administrator named admin; no password was changed");
      await tx.apiToken.updateMany({ where: { createdBy: account.id, revokedAt: null }, data: { revokedAt: new Date() } });
    }, { isolationLevel: "ReadCommitted" });
    console.log("Password updated successfully for admin");
  } finally {
    await prisma.$disconnect();
  }
}

resetPassword().catch((e) => {
  console.error(e);
  process.exit(1);
});
