/** The rate limiter trusts this header only in processes that stamp every request. */
export const PEER_ADDRESS_HEADER = "x-vch-peer-address";
const STAMPING_MARKER = "VCH_PEER_ADDRESS_STAMPED";

/** Called once by the custom server before it accepts connections. */
export function markPeerAddressStamping(): void {
  process.env[STAMPING_MARKER] = "1";
}

/** Whether this process stamps every request with its connection address. */
export function peerAddressIsStamped(): boolean {
  return process.env[STAMPING_MARKER] === "1";
}
