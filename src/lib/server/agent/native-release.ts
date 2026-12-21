import { z } from "zod";
import { NATIVE_AGENT_PIN } from "./native-release-pin";

/**
 * Where a native Windows install takes its program from: the builds .github/workflows/release.yml publishes for a
 * v* tag. The installer checks what it downloads, or the local copy an operator supplies, against the size and
 * SHA-256 pinned in the hub's own code, never against anything served next to the program.
 */
export const NATIVE_AGENT_DOWNLOADS = "https://github.com/whrkhldsb-star/VControlHub/releases/download/";

/** A release tag as the release workflow accepts one: "v" and the package's SemVer version. */
export const NATIVE_AGENT_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export const NATIVE_AGENT_ARCHITECTURES = ["amd64", "arm64"] as const;
export type NativeAgentArchitecture = (typeof NATIVE_AGENT_ARCHITECTURES)[number];

/** Far above a real build (about 10 MiB), so a corrupt pin cannot make the installer reserve unbounded memory. */
const MAX_PROGRAM_BYTES = 256 * 1024 * 1024;

const program = (arch: NativeAgentArchitecture) => z.strictObject({
  name: z.literal(`vch-agent-windows-${arch}.exe`),
  size: z.int().positive().max(MAX_PROGRAM_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** What scripts/pin-native-agent-release.mjs writes: null until a release is pinned. */
export const nativeAgentPin = z.strictObject({
  tag: z.string().regex(NATIVE_AGENT_TAG),
  windows: z.strictObject({ amd64: program("amd64"), arm64: program("arm64") }),
}).nullable();

export type NativeAgentProgram = { name: string; size: number; sha256: string; url: string };
export type NativeWindowsAgentRelease = {
  tag: string;
  /** What the installed program reports on every poll: the workflow builds it with the tag's version. */
  version: string;
  programs: Record<NativeAgentArchitecture, NativeAgentProgram>;
};

/**
 * The pinned native Windows Agent, or null while no build has been published for this hub: the hub then stages no
 * native Windows install and the server page offers the script Agent. A malformed pin throws.
 */
export function nativeWindowsAgentRelease(): NativeWindowsAgentRelease | null {
  const pinned = nativeAgentPin.parse(NATIVE_AGENT_PIN);
  if (!pinned) return null;
  const located = (arch: NativeAgentArchitecture) => {
    const pin = pinned.windows[arch];
    return { ...pin, url: `${NATIVE_AGENT_DOWNLOADS}${pinned.tag}/${pin.name}` };
  };
  return {
    tag: pinned.tag,
    version: `vch-agent/${pinned.tag.slice(1)}`,
    programs: { amd64: located("amd64"), arm64: located("arm64") },
  };
}
