import { serviceT } from "@/lib/i18n/service-locale";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";

export type DockerIssue = "ssh" | "client" | "curl" | "daemon" | "permission";

/** Only interpret diagnostics from the external program. SSH transport errors never reach this step. */
export function dockerProbeIssue(stage: "client" | "daemon" | "curl", code: unknown, stderr: string): DockerIssue {
  if (code === "EACCES" || code === "EPERM" || code === 126 || /permission denied|access (?:is )?denied|operation not permitted|elevated privileges/i.test(stderr)) {
    return "permission";
  }
  if (code === "ENOENT" || code === 127 || /(?:command )?not found|no such file/i.test(stderr)) {
    if (stage === "client") return "client";
    if (stage === "curl" && code === 127) return "curl";
  }
  return "daemon";
}

function guidanceKeys(dockerIssue: DockerIssue, remote: boolean, platform: NodeJS.Platform): { message: string; installHint: string } {
  const windows = !remote && platform === "win32";
  const mac = !remote && platform === "darwin";
  switch (dockerIssue) {
    case "ssh":
      return { message: "backend.docker.ssh", installHint: "backend.docker.checkSsh" };
    case "curl":
      return { message: "backend.docker.curl", installHint: "backend.docker.installCurl" };
    case "client":
      return {
        message: "backend.quick-service.dockerNotInstalled",
        installHint: windows ? "backend.docker.installWindows" : mac ? "backend.docker.installMac" : "backend.docker.installLinux",
      };
    case "permission":
      return {
        message: "backend.docker.denied",
        installHint: windows ? "backend.docker.accessWindows" : remote ? "backend.docker.accessRemote" : "backend.docker.accessLocal",
      };
    case "daemon":
      return {
        message: "backend.quick-service.dockerNotRunning",
        installHint: windows || mac ? "backend.docker.startDesktop" : "backend.docker.startLinux",
      };
  }
}

export async function dockerGuidance(dockerIssue: DockerIssue, remote: boolean, platform = process.platform) {
  const t = await serviceT();
  const { message, installHint } = guidanceKeys(dockerIssue, remote, platform);
  return { dockerIssue, message: t(message), installHint: t(installHint) };
}

/** The same guidance as the failure of background work: kept by code, told in the language of whoever reads it. */
export function storedDockerGuidance(dockerIssue: DockerIssue, remote: boolean, platform = process.platform): string {
  const { message, installHint } = guidanceKeys(dockerIssue, remote, platform);
  return encodeStructuredMessage({
    code: "backend.quick-service.dockerUnavailable",
    params: { message: encodeStructuredMessage({ code: message }), hint: encodeStructuredMessage({ code: installHint }) },
  });
}
