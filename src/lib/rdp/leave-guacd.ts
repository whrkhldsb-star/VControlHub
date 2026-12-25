import type { Socket } from "node:net";
import { instruction } from "./protocol";
import { TUNNEL_CLOSE_GRACE_MS } from "./ws-policy";

/**
 * guacd sits behind the rootless Docker port proxy, which does not always
 * pass a closed socket on: guacd then kept the RDP connection logged in to
 * Windows until its own 15 s input timeout. A reconnect inside that window
 * had to take the session over from the leftover connection: the sign-in
 * screen showed "Other user", and the leftover was kicked off ("Disconnected
 * by other connection"). Tell guacd the user is leaving, then close.
 */
export function leaveGuacd(socket: Socket) {
  if (socket.connecting || !socket.writable) { socket.destroy(); return; }
  socket.end(instruction("disconnect"));
  setTimeout(() => socket.destroy(), TUNNEL_CLOSE_GRACE_MS).unref?.();
}
