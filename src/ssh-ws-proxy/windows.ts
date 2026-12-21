import type { Server } from "@prisma/client";
import { prisma } from "@/lib/db";
import { decryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { resolveStorageSshPort } from "@/lib/ssh/sftp-credentials";

type WindowsTerminalServer = Pick<Server,
	"id" | "teamId" | "host" | "port" | "operatingSystem" | "password" | "hostKeySha256"
>;

export async function resolveWindowsTerminal(srv: WindowsTerminalServer, connectHost?: string) {
	// Windows terminals ride the OpenSSH Server captured by the cloud-storage
	// binding: the SFTP port/username/host-key live on the bound StorageNode
	// (server.port is the RDP port), and the SFTP password on the server row.
	// Without a binding there is no SSH endpoint to open a shell on.
	const sftpNode = await prisma.storageNode.findUnique({
		where: { serverId: srv.id },
		select: { host: true, port: true, username: true, hostKeySha256: true },
	});
	if (!sftpNode || !srv.password || !sftpNode.username) return null;
	// The profile records the pin it verified on the server; the drive, when it holds one, must name the same key.
	const pin = srv.hostKeySha256;
	if (!pin || (sftpNode.hostKeySha256 && sftpNode.hostKeySha256 !== pin) ||
		(sftpNode.host != null && sftpNode.host.toLowerCase() !== srv.host.toLowerCase())) return null;
	// The second lookup verifies the parent and the binding as one snapshot before decrypting.
	const bound = await prisma.server.findFirst({
		where: {
			id: srv.id,
			enabled: true,
			host: srv.host,
			teamId: srv.teamId,
			password: srv.password,
			hostKeySha256: srv.hostKeySha256,
			storageNode: {
				is: {
					serverId: srv.id,
					driver: "SFTP",
					teamId: srv.teamId,
					host: sftpNode.host ?? null,
					port: sftpNode.port,
					username: sftpNode.username,
					hostKeySha256: sftpNode.hostKeySha256,
				},
			},
		},
		select: { id: true },
	});
	if (!bound) return null;
	return {
		teamId: srv.teamId,
		host: srv.host,
		...(connectHost ? { connectHost } : {}),
		port: resolveStorageSshPort({ port: sftpNode.port, server: srv }),
		username: sftpNode.username,
		connectionType: "PASSWORD",
		hostKeySha256: pin,
		privateKey: undefined,
		passphrase: undefined,
		password: decryptServerPassword(srv.password),
	};
}
