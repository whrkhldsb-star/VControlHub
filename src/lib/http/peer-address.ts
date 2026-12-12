/**
 * The connection's own address, for rate-limit buckets when no reverse proxy is trusted (`TRUSTED_PROXY_HOPS=0`,
 * the Compose default where the app is exposed directly).
 *
 * Next's route handlers only see headers, not the socket. The custom server (`src/server.ts`) therefore writes the
 * socket's address into {@link PEER_ADDRESS_HEADER} on every request, after removing any copy the client sent, and
 * marks the process ({@link markPeerAddressStamping}). `getClientIp` reads the header only in a process so marked:
 * under `next dev` or another server nothing stamps it, and a client-supplied value is never trusted.
 */
import type { IncomingMessage } from "node:http";
import { PEER_ADDRESS_HEADER } from "@/lib/rate-limit/peer-address";

export { PEER_ADDRESS_HEADER, markPeerAddressStamping, peerAddressIsStamped } from "@/lib/rate-limit/peer-address";

/** Replace whatever the client sent under {@link PEER_ADDRESS_HEADER} with the socket's address. */
export function stampPeerAddress(req: IncomingMessage): void {
	const raw = req.rawHeaders;
	for (let index = raw.length - 2; index >= 0; index -= 2) {
		if (raw[index]!.toLowerCase() === PEER_ADDRESS_HEADER) raw.splice(index, 2);
	}
	const address = req.socket?.remoteAddress;
	if (address) {
		req.headers[PEER_ADDRESS_HEADER] = address;
		raw.push(PEER_ADDRESS_HEADER, address);
	} else {
		delete req.headers[PEER_ADDRESS_HEADER];
	}
}
