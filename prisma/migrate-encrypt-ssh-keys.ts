/**
 * One-time migration: encrypt plaintext SSH private keys already stored in the database.
 *
 * Run with: npx tsx prisma/migrate-encrypt-ssh-keys.ts
 *
 * The decryptSshPrivateKey helper is backward-compatible (passes plaintext
 * through unchanged), so this migration is safe to run multiple times —
 * already-encrypted values are detected by isEncrypted() and skipped.
 */

import { PrismaClient } from "@prisma/client";
import { createPrismaPgAdapter } from "../src/lib/db/pg-adapter";
import { encrypt, isEncrypted } from "../src/lib/crypto/service";

// A one-shot process must never let the development fallback invent an
// encryption key: after it exits nothing could decrypt the migrated rows.
if (!process.env.DATABASE_URL || !process.env.ENCRYPTION_KEY?.trim()) {
	console.error("ERROR: set DATABASE_URL and the installation's persistent ENCRYPTION_KEY before migrating.");
	process.exit(1);
}

const adapter = createPrismaPgAdapter(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter });

async function main() {
	const keys = await prisma.sshKey.findMany({
		where: { privateKey: { not: null } },
		select: { id: true, privateKey: true },
	});

	let migrated = 0;
	let skipped = 0;

	for (const key of keys) {
		const pv = key.privateKey;
		if (!pv) continue;

		if (isEncrypted(pv)) {
			skipped++;
			continue;
		}

		const encrypted = encrypt(pv);
		const { count } = await prisma.sshKey.updateMany({
			where: { id: key.id, privateKey: pv },
			data: { privateKey: encrypted },
		});
		if (!count) { skipped++; continue; } // A rotation or deletion won the race.
		migrated++;
		console.log(`✅ Encrypted privateKey for SSH key ${key.id}`);
	}

	console.log(`\nMigration complete: ${migrated} encrypted, ${skipped} skipped, ${keys.length} total.`);
}

main().catch(() => {
	// A Prisma error can include the conditional write arguments (plaintext key).
	console.error("SSH key migration failed; verify the database connection and configuration before retrying.");
	process.exitCode = 1;
}).finally(() => prisma.$disconnect());
