import { auditUserAction } from "@/lib/auth/audit-log";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { getRemoteApps, normalizedAppToTemplate } from "./app-source-sync";
import { SERVICE_CATALOG } from "./catalog";
import { prepareInstallSecrets } from "./install-notice";
import { enqueueQuickServiceJob } from "./job-worker";
import { quickServiceEndpointFingerprint, type quickServiceRemoteTarget } from "./target-identity";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";
import { ReviewChangedError, templateRevision } from "./template-revision";
import type { ServiceTemplate } from "./types";

export async function resolveInstallTemplate(slug: string, reviewedRevision?: string) {
  let template = SERVICE_CATALOG.find(item => item.slug === slug);
  let revision: string | undefined;
  if (!template) {
    const [app] = await getRemoteApps(slug);
    if (app) {
      template = normalizedAppToTemplate(app);
      revision = templateRevision(template);
    }
  }
  if (revision !== reviewedRevision) throw new ReviewChangedError();
  if (!template) throw new ValidationError(apiCopy("apiCopy.unknown.service.f4ff8c32"));
  return template;
}

export async function queueQuickServiceInstall(input: {
  userId: string;
  apiTokenId?: string | null;
  template: ServiceTemplate;
  revision?: string;
  customPort?: number;
  remote?: ReturnType<typeof quickServiceRemoteTarget>;
}) {
  const { userId, template, revision, customPort, remote } = input;
  const serverId = remote?.serverId ?? null;
  const instanceKey = serverId ?? HUB_HOST_INSTANCE_KEY;
  // Hub-host installations belong to the platform even when the administrator selected a customer.
  const teamId = remote?.expectedTeamId ?? null;
  if (remote) {
    const server = await prisma.server.findUnique({
      where: { id: remote.serverId, teamId, ...remote.endpoint },
      select: { enabled: true },
    });
    if (!server?.enabled) throw new ValidationError(apiCopy("apiCopy.target.vps.not.found.or.disabled.398d5671"));
  }

  const prepared = prepareInstallSecrets(template);
  const { job, taskId, reused } = await enqueueQuickServiceJob({
    title: t("backend.quick-service.job.install", { name: template.name }),
    teamId,
    createdBy: userId,
    payload: {
      ...(input.apiTokenId && { apiTokenId: input.apiTokenId }),
      ...(remote && { endpointFingerprint: quickServiceEndpointFingerprint(remote.endpoint) }),
      action: "install",
      slug: template.slug,
      template: prepared.template,
      ...(revision && { revision }),
      customPort, instanceKey, serverId,
      installNoticeCredentials: prepared.credentials,
      installNoticeNotes: prepared.notes,
    },
  });
  await auditUserAction(userId, "quick_service.install", {
    slug: template.slug, templateName: template.name, instanceKey, serverId,
  }, undefined, teamId);

  // Generated sign-in details are delivered only through the requester's reveal link.
  const credentialsPending = reused
    ? job.createdBy === userId
    : prepared.credentials.length > 0 || prepared.notes.length > 0;
  return {
    success: true, queued: true, reused, jobId: job.id, taskId, status: job.status, credentialsPending,
    message: reused ? t("backend.quick-service.job.reused") : t("backend.quick-service.job.installQueued"),
  };
}
