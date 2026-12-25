/**
 * Ports a download link may not name: the "bad ports" of the Fetch standard (https://fetch.spec.whatwg.org/#port-blocking),
 * which belong to other protocols (mail, SSH, DNS, file sharing, chat). A link to one of them would let a download speak
 * to such a service from the hub or a server; any other port is an ordinary web server. Browser-safe.
 */
const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554,
  556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isBadDownloadPort(port: number): boolean {
  return !Number.isInteger(port) || port < 0 || port > 65535 || BAD_PORTS.has(port);
}

/** The port a link connects to: the one it names, or its scheme's. */
export function downloadSourcePort(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}
