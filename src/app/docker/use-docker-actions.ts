import { useCallback, useRef, useState, type RefObject } from "react";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import type { ComposeActionResult } from "@/lib/docker/compose-projects";
import type { Container } from "./docker-helpers";

export type ContainerAction = "start" | "stop" | "restart" | "remove";
export type ProjectAction = "up" | "down" | "start" | "stop" | "restart" | "ps";

const PROJECT_ACTION_DONE = {
  up: "dockerPage.project.done.up",
  down: "dockerPage.project.done.down",
  start: "dockerPage.project.done.start",
  stop: "dockerPage.project.done.stop",
  restart: "dockerPage.project.done.restart",
} as const satisfies Record<Exclude<ProjectAction, "ps">, string>;

/**
 * An action that interrupts a running service and waits for the operator's confirmation. `typed` is set when
 * it concerns VControlHub's own containers on the hub host: the name has to be typed, and the request then
 * carries `confirmSelfTarget`.
 */
export type PendingDisruption =
  | { kind: "container"; container: Container; action: "stop" | "restart" | "remove"; typed: boolean }
  | { kind: "project"; project: string; action: "stop" | "restart" | "up" | "down"; typed: boolean };

/** The server refused an action on the control plane until the name is typed (409 with `requiresConfirmation`). */
function needsTypedConfirmation(error: unknown): boolean {
  const body = (error as { body?: { details?: { requiresConfirmation?: unknown }; requiresConfirmation?: unknown } } | null)?.body;
  return body?.details?.requiresConfirmation === true || body?.requiresConfirmation === true;
}

type ActionContext = {
  selectedServerId: string;
  selectedServerIdRef: RefObject<string>;
  fetchContainers: () => Promise<void>;
  setDialogError: (error: string) => void;
  setPendingDisruption: (pending: PendingDisruption | null) => void;
};

function useContainerActions(context: ActionContext) {
  const { selectedServerId, selectedServerIdRef, fetchContainers, setDialogError, setPendingDisruption } = context;
  const { t } = useI18n();
  const { addToast } = useToast();
  // One entry per container with a request in flight. A single id made a second container's buttons live again
  // as soon as the first answer came back, while its own request was still running.
  const [busyContainers, setBusyContainers] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingRemoval, setPendingRemoval] = useState<Container | null>(null);
  const closeRemovalDialog = useCallback(() => setPendingRemoval(null), []);
  const removeCancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const handleAction = async (container: Container, action: ContainerAction, options: { confirmSelfTarget?: boolean; inDialog?: boolean } = {}) => {
    const id = container.Id;
    const serverAtAction = selectedServerId;
    setBusyContainers((current) => new Set(current).add(id));
    setDialogError("");
    try {
      const data = await api.post<{ ok?: boolean; error?: string; message?: string }>("/api/docker/containers", {
        id,
        action,
        ...(serverAtAction ? { serverId: serverAtAction } : {}),
        ...(options.confirmSelfTarget ? { confirmSelfTarget: true } : {}),
      });
      if (data?.ok === false) {
        const reason = typeof data.error === "string" ? data.error : typeof data.message === "string" ? data.message : "";
        throw new Error(reason);
      }
      // Skip the post-action refresh when the user switched servers while
      // the POST was in flight: the stale closure would abort the new
      // selection's request and overwrite its list with the old server's
      // containers. The new selection's own effect has already refreshed.
      if (selectedServerIdRef.current !== serverAtAction) return;
      addToast("success", t("dockerPage.action.done", { action: t(`dockerPage.action.${action}`) }));
      if (action === "remove") setPendingRemoval(null);
      setPendingDisruption(null);
      await fetchContainers();
    } catch (err) {
      if (selectedServerIdRef.current !== serverAtAction) return;
      const message = getErrorMessage(err, t("dockerPage.error.action"));
      // The server found a control-plane container the list did not mark: ask for the name now.
      if (needsTypedConfirmation(err) && action !== "start") {
        setPendingRemoval(null);
        setPendingDisruption({ kind: "container", container, action, typed: true });
        setDialogError(message);
      } else if (action === "remove" || options.inDialog) setDialogError(message);
      else addToast("error", message);
    } finally {
      setBusyContainers((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  /** Stop and restart interrupt whatever the container serves: they are confirmed first. */
  const requestContainerAction = (container: Container, action: "stop" | "restart") => {
    setDialogError("");
    setPendingDisruption({ kind: "container", container, action, typed: Boolean(container.VchControlPlane) });
  };

  const requestRemoval = (container: Container) => {
    setDialogError("");
    // One of VControlHub's own containers: the name is typed, as for stopping it.
    if (container.VchControlPlane) setPendingDisruption({ kind: "container", container, action: "remove", typed: true });
    else setPendingRemoval(container);
  };

  const confirmRemoval = async () => {
    if (!pendingRemoval) return;
    const container = pendingRemoval;
    await handleAction(container, "remove");
  };

  return {
    busyContainers, pendingRemoval, closeRemovalDialog, removeCancelButtonRef,
    handleAction, requestContainerAction, requestRemoval, confirmRemoval,
  };
}

type ProjectGroup = { project: string; containers: Container[] };

function useProjectActions(context: ActionContext, grouped: ProjectGroup[]) {
  const { selectedServerId, selectedServerIdRef, fetchContainers, setDialogError, setPendingDisruption } = context;
  const { t } = useI18n();
  const { addToast } = useToast();
  const [projectActionLoading, setProjectActionLoading] = useState<string | null>(null);
  const [pendingProjectDown, setPendingProjectDown] = useState<string | null>(null);
  const [projectStatus, setProjectStatus] = useState<{ project: string; output: string } | null>(null);
  const activeRequest = useRef(0);
  const resetProject = useCallback(() => {
    activeRequest.current++;
    setProjectActionLoading(null);
    setPendingProjectDown(null);
    setProjectStatus(null);
  }, []);

  const runProjectAction = async (
    project: string,
    action: ProjectAction,
    options: { confirmSelfTarget?: boolean; inDialog?: boolean } = {},
  ) => {
    const serverAtAction = selectedServerId;
    const request = ++activeRequest.current;
    setProjectActionLoading(`${project}:${action}`);
    setDialogError("");
    try {
      const data = await api.post<ComposeActionResult & { ok?: boolean; error?: string }>("/api/docker/compose", {
        project,
        action,
        ...(serverAtAction ? { serverId: serverAtAction } : {}),
        ...(options.confirmSelfTarget ? { confirmSelfTarget: true } : {}),
      });
      if (selectedServerIdRef.current !== serverAtAction) return;
      if (data.ok === false) {
        const reason = typeof data.error === "string" ? data.error : typeof data.message === "string" ? data.message : "";
        throw new Error(reason);
      }
      if (action === "ps") {
        if (request !== activeRequest.current) return;
        const summary = data.containers?.map(row => [row.name, row.image, row.state, row.status].join("\t")).join("\n");
        setProjectStatus({ project, output: summary || data.stdout?.trim() || data.message || t("dockerPage.empty") });
        return;
      }
      // What was done, said as done; without the compose command on the server the hub acted on each container.
      const done = t(PROJECT_ACTION_DONE[action], { project });
      addToast("success", data.mode === "compose-cli" ? done : t("dockerPage.project.doneByContainer", { done }));
      if (action === "down") setPendingProjectDown(null);
      setPendingDisruption(null);
      // Same stale-closure guard as handleAction: never let an action that
      // started on server A refresh the list after the user moved to B.
      if (selectedServerIdRef.current === serverAtAction) {
        await fetchContainers();
      }
    } catch (err) {
      if (selectedServerIdRef.current !== serverAtAction) return;
      const message = getErrorMessage(err, t("dockerPage.project.failed"));
      if (needsTypedConfirmation(err) && (action === "stop" || action === "restart" || action === "up" || action === "down")) {
        setPendingProjectDown(null);
        setPendingDisruption({ kind: "project", project, action, typed: true });
        setDialogError(message);
      } else if (action === "down" || options.inDialog) setDialogError(message);
      else addToast("error", message);
    } finally {
      if (request === activeRequest.current) setProjectActionLoading(null);
    }
  };

  const confirmProjectDown = async () => {
    if (!pendingProjectDown) return;
    const project = pendingProjectDown;
    await runProjectAction(project, "down");
  };

  const handleProjectAction = async (
    project: string,
    action: ProjectAction,
  ) => {
    const controlPlane = grouped.find((group) => group.project === project)?.containers.some((container) => container.VchControlPlane) ?? false;
    if (action === "down" && !controlPlane) {
      // Destructive: use in-app ConfirmDialog (not browser window.confirm).
      setPendingProjectDown(project);
      setDialogError("");
      return;
    }
    // Stop, restart and "up" (which recreates changed containers) interrupt the whole project: confirmed first.
    if (action === "stop" || action === "restart" || action === "up" || action === "down") {
      setDialogError("");
      setPendingDisruption({ kind: "project", project, action, typed: controlPlane });
      return;
    }
    await runProjectAction(project, action);
  };

  return {
    projectActionLoading, pendingProjectDown, setPendingProjectDown,
    projectStatus, setProjectStatus, resetProject,
    runProjectAction, handleProjectAction, confirmProjectDown,
  };
}

export function useDockerActions(
  selectedServerId: string,
  selectedServerIdRef: RefObject<string>,
  fetchContainers: () => Promise<void>,
  grouped: ProjectGroup[],
) {
  const [pendingDisruption, setPendingDisruption] = useState<PendingDisruption | null>(null);
  const [dialogError, setDialogError] = useState("");
  const context = { selectedServerId, selectedServerIdRef, fetchContainers, setPendingDisruption, setDialogError };
  const containers = useContainerActions(context);
  const { runProjectAction, resetProject, ...projects } = useProjectActions(context, grouped);
  const { closeRemovalDialog } = containers;

  const resetActions = useCallback(() => {
    closeRemovalDialog();
    resetProject();
    setPendingDisruption(null);
    setDialogError("");
  }, [closeRemovalDialog, resetProject]);

  const cancelDisruption = () => {
    setPendingDisruption(null);
    setDialogError("");
  };

  const confirmDisruption = async () => {
    const pending = pendingDisruption;
    if (!pending) return;
    if (pending.kind === "container") {
      await containers.handleAction(pending.container, pending.action, { confirmSelfTarget: pending.typed, inDialog: true });
    } else {
      await runProjectAction(pending.project, pending.action, { confirmSelfTarget: pending.typed, inDialog: true });
    }
  };

  return {
    ...containers, ...projects, resetActions, dialogError,
    pendingDisruption, cancelDisruption, confirmDisruption,
  };
}
