import { serviceT } from "@/lib/i18n/service-locale";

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

export async function dockerGuidance(dockerIssue: DockerIssue, remote: boolean, platform = process.platform) {
  const t = await serviceT();
  const windows = !remote && platform === "win32";
  const mac = !remote && platform === "darwin";
  switch (dockerIssue) {
    case "ssh":
      return { dockerIssue, message: t("backend.docker.ssh"), installHint: t("backend.docker.checkSsh") };
    case "curl":
      return { dockerIssue, message: t("backend.docker.curl"), installHint: t("backend.docker.installCurl") };
    case "client":
      return {
        dockerIssue, message: t("backend.quick-service.dockerNotInstalled"),
        installHint: windows ? t("backend.docker.installWindows") : mac ? t("backend.docker.installMac") : t("backend.docker.installLinux"),
      };
    case "permission":
      return {
        dockerIssue, message: t("backend.docker.denied"),
        installHint: windows ? t("backend.docker.accessWindows") : remote ? t("backend.docker.accessRemote") : t("backend.docker.accessLocal"),
      };
    case "daemon":
      return {
        dockerIssue, message: t("backend.quick-service.dockerNotRunning"),
        installHint: windows || mac ? t("backend.docker.startDesktop") : t("backend.docker.startLinux"),
      };
  }
}
