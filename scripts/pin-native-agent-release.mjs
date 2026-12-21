#!/usr/bin/env node
/**
 * Pins the native Windows Agent the hub installs: node scripts/pin-native-agent-release.mjs <tag>
 *
 * Reads the release's vch-agent.sha256, downloads both Windows builds from that release, checks each against the
 * list, and writes their names, sizes and SHA-256 to src/lib/server/agent/native-release-pin.ts. It downloads only
 * from the release URL and the HTTPS storage GitHub redirects it to. Run it after the release workflow published the
 * tag; it changes nothing on GitHub.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RELEASE_DOWNLOADS = "https://github.com/whrkhldsb-star/VControlHub/releases/download/";
/** The tags the release workflow builds: "v" and a SemVer version (scripts/verify-release-version.mjs). */
export const RELEASE_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ARCHITECTURES = ["amd64", "arm64"];
const CHECKSUMS_LIMIT = 64 * 1024;
const PROGRAM_LIMIT = 256 * 1024 * 1024;
const PIN_FILE = new URL("../src/lib/server/agent/native-release-pin.ts", import.meta.url);

/** Follows at most five redirects, each over HTTPS, and reads at most `limit` bytes. */
export async function download(url, limit, fetchImpl = fetch) {
  let location = url;
  for (let hop = 0; hop <= 5; hop++) {
    if (new URL(location).protocol !== "https:") throw new Error(`Refusing to download ${location}: not HTTPS`);
    const response = await fetchImpl(location, { redirect: "manual" });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get("location");
      if (!next) throw new Error(`${location} redirected without a location`);
      location = new URL(next, location).href;
      continue;
    }
    if (!response.ok || !response.body) throw new Error(`${url} answered HTTP ${response.status}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error(`${url} is larger than ${limit} bytes`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error(`${url} redirected more than five times`);
}

/** `sha256sum` output: one "<sha256>  <name>" line per file ("*" before the name in binary mode). */
export function parseChecksums(text) {
  const sums = new Map();
  for (const line of text.split(/\r?\n/).filter(line => line.trim())) {
    const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim());
    if (!match) throw new Error(`Unexpected line in vch-agent.sha256: ${line}`);
    sums.set(match[2], match[1]);
  }
  return sums;
}

export async function pinNativeAgentRelease(tag, fetchImpl = fetch) {
  if (!RELEASE_TAG.test(tag ?? "")) throw new Error(`Not a release tag: ${tag} (expected v<major>.<minor>.<patch>)`);
  const base = `${RELEASE_DOWNLOADS}${tag}/`;
  const sums = parseChecksums((await download(base + "vch-agent.sha256", CHECKSUMS_LIMIT, fetchImpl)).toString("utf8"));
  const windows = {};
  for (const arch of ARCHITECTURES) {
    const name = `vch-agent-windows-${arch}.exe`;
    const listed = sums.get(name);
    if (!listed) throw new Error(`vch-agent.sha256 of ${tag} lists no ${name}`);
    const bytes = await download(base + name, PROGRAM_LIMIT, fetchImpl);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== listed) throw new Error(`${name} of ${tag} has SHA-256 ${sha256}, but vch-agent.sha256 lists ${listed}`);
    windows[arch] = { name, size: bytes.length, sha256 };
  }
  return { tag, windows };
}

export function pinModule(pin) {
  return [
    "// Written by scripts/pin-native-agent-release.mjs from a published release: change it only by running that script.",
    `export const NATIVE_AGENT_PIN: unknown = ${JSON.stringify(pin, null, 2)};`,
    "",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const pin = await pinNativeAgentRelease(process.argv[2]);
    writeFileSync(PIN_FILE, pinModule(pin));
    console.log(`Pinned vch-agent ${pin.tag} in ${fileURLToPath(PIN_FILE)}:`);
    for (const arch of ARCHITECTURES) {
      const { name, size, sha256 } = pin.windows[arch];
      console.log(`  ${arch}: ${name} ${size} bytes sha256 ${sha256}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
