import type { QuickServiceJobState } from "@/lib/quick-service/job-status-query";
import type { JobStateDenial } from "./job-states";

export type QuickServiceMessage = {
  /** "info" is neutral: a queued job has not done anything yet, so it is not a green success. */
  type: "ok" | "err" | "info";
  text: string;
  taskId?: string | null;
};

export type QuickServiceActionResult = {
  success?: boolean;
  queued?: boolean;
  jobId?: string;
  taskId?: string;
  message?: string;
  status?: string;
  updated?: boolean;
  /** The install's generated sign-in details will arrive as a reveal link in the notifications. */
  credentialsPending?: boolean;
  health?: string | null;
  logTail?: string | null;
};

/** A job this page queued and follows until it finishes. */
export type QuickServiceTrackedJob = {
  jobId: string;
  taskId: string;
  slug: string;
  name: string;
  action: string;
  /** "" = hub host */
  serverId: string;
  since: number;
  status: "pending" | "running";
};

export type ConfigPreviewAction = "install" | "update";

export type ConfigPreviewItem = {
  slug: string;
  revision?: string;
  name: string;
  defaultPort: number;
  port: number | null;
};

export type ConfigPreview<TItem extends ConfigPreviewItem = ConfigPreviewItem> = {
  action: ConfigPreviewAction;
  item: TItem;
  port: number;
  targetLabel?: string;
  reviewChanged?: boolean;
};

export type AddSourceInput = {
  name: string;
  displayName: string;
  url: string;
  type: "json" | "github" | "linuxserver";
};

export type UninstallTarget = {
  slug: string;
  deleteVolumes: boolean;
  /** What the card calls the app, for the message when the job ends. */
  name?: string;
};

export type UseQuickServiceActionsInput = {
  fetchCatalog: () => Promise<unknown>;
  fetchSources: () => Promise<void>;
  /** empty = hub-host */
  selectedServerId?: string;
  canReadTasks?: boolean;
  /**
   * Reads where queued jobs stand. Without it a queued job is followed by
   * catalog refreshes alone, for a short while.
   */
  fetchJobStates?: (jobIds: string[], signal: AbortSignal) => Promise<QuickServiceJobState[] | JobStateDenial>;
};

export type UseQuickServiceActionsResult = {
  actionSlug: string | null;
  syncing: string | null;
  /** Queued jobs of the selected target that have not finished yet. */
  pendingJobs: QuickServiceTrackedJob[];
  /** Whether the app has a request in flight or a queued job that has not finished, on the selected target. */
  isBusy: (slug: string) => boolean;
  showMessage: (msg: QuickServiceMessage) => void;
  doInstall: (preview: ConfigPreview) => Promise<boolean | "reviewChanged">;
  doAction: (slug: string, action: string, name?: string) => Promise<void>;
  doUninstall: (target: UninstallTarget) => Promise<void>;
  doSync: (sourceId?: string) => Promise<void>;
  doToggleSource: (sourceId: string, enabled: boolean) => Promise<void>;
  doDeleteSource: (id: string) => Promise<void>;
  doAddSource: (input: AddSourceInput) => Promise<boolean>;
};
