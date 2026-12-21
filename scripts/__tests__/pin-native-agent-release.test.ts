// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nativeAgentPin } from "@/lib/server/agent/native-release";
import { pinModule, pinNativeAgentRelease } from "../pin-native-agent-release.mjs";

const RELEASE = "https://github.com/whrkhldsb-star/VControlHub/releases/download/v9.8.7/";
const STORAGE = "https://release-assets.githubusercontent.com/";
const amd64 = Buffer.from("amd64 build");
const arm64 = Buffer.from("arm64 build");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const checksums = (amd64Sum = sha256(amd64)) => [
  `${sha256(Buffer.from("linux build"))}  vch-agent-linux-amd64`,
  `${amd64Sum}  vch-agent-windows-amd64.exe`,
  `${sha256(arm64)} *vch-agent-windows-arm64.exe`,
  "",
].join("\n");

/** A release answering like GitHub: each download redirects to the asset storage. */
function release(files: Record<string, Buffer | string>, requested: string[] = [], storage = STORAGE) {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith(RELEASE)) {
      const name = url.slice(RELEASE.length);
      return name in files ? new Response(null, { status: 302, headers: { location: `${storage}${name}?token=signed` } }) : new Response("Not Found", { status: 404 });
    }
    const body = files[new URL(url).pathname.slice(1)];
    return new Response(typeof body === "string" ? body : body && new Uint8Array(body), { status: 200 });
  }) as typeof fetch;
}

describe("pin-native-agent-release", () => {
  it("pins both Windows builds after checking each against the release's checksum list", async () => {
    const requested: string[] = [];
    const pin = await pinNativeAgentRelease("v9.8.7", release({
      "vch-agent.sha256": checksums(), "vch-agent-windows-amd64.exe": amd64, "vch-agent-windows-arm64.exe": arm64,
    }, requested));
    expect(pin).toEqual({ tag: "v9.8.7", windows: {
      amd64: { name: "vch-agent-windows-amd64.exe", size: amd64.length, sha256: sha256(amd64) },
      arm64: { name: "vch-agent-windows-arm64.exe", size: arm64.length, sha256: sha256(arm64) },
    } });
    expect(nativeAgentPin.parse(pin)).toEqual(pin);
    expect(requested.filter(url => !url.startsWith(STORAGE))).toEqual(
      ["vch-agent.sha256", "vch-agent-windows-amd64.exe", "vch-agent-windows-arm64.exe"].map(name => RELEASE + name),
    );
    const written = pinModule(pin);
    expect(written.split("\n")[0]).toBe("// Written by scripts/pin-native-agent-release.mjs from a published release: change it only by running that script.");
    expect(JSON.parse(written.slice(written.indexOf("= ") + 2, written.lastIndexOf(";")))).toEqual(pin);
  });

  it("refuses a build the checksum list does not vouch for", async () => {
    const files = { "vch-agent.sha256": checksums("0".repeat(64)), "vch-agent-windows-amd64.exe": amd64, "vch-agent-windows-arm64.exe": arm64 };
    await expect(pinNativeAgentRelease("v9.8.7", release(files))).rejects.toThrow(/vch-agent-windows-amd64\.exe of v9\.8\.7 has SHA-256 [0-9a-f]{64}, but vch-agent\.sha256 lists 0{64}/);
    const { "vch-agent-windows-arm64.exe": _missing, ...withoutArm } = { ...files, "vch-agent.sha256": checksums() };
    await expect(pinNativeAgentRelease("v9.8.7", release(withoutArm))).rejects.toThrow("answered HTTP 404");
    await expect(pinNativeAgentRelease("v9.8.7", release({ "vch-agent.sha256": "not a checksum line\n" }))).rejects.toThrow("Unexpected line in vch-agent.sha256");
  });

  it("downloads over HTTPS only and only for a release tag", async () => {
    const files = { "vch-agent.sha256": checksums(), "vch-agent-windows-amd64.exe": amd64, "vch-agent-windows-arm64.exe": arm64 };
    await expect(pinNativeAgentRelease("v9.8.7", release(files, [], "http://release-assets.example/"))).rejects.toThrow("not HTTPS");
    const requested: string[] = [];
    for (const tag of ["latest", "9.8.7", "v9.8", "v9.8.7/../../x", undefined]) {
      await expect(pinNativeAgentRelease(tag as string, release(files, requested))).rejects.toThrow("Not a release tag");
    }
    expect(requested).toEqual([]);
  });
});
