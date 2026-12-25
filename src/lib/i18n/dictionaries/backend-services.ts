/** Service messages shared by server handlers and standalone processes. */
import * as ai from "./backend/ai";
import * as authUser from "./backend/auth-user";
import * as backupSystem from "./backend/backup-system";
import * as commandTasks from "./backend/command-tasks";
import * as deployment from "./backend/deployment";
import * as downloadsSync from "./backend/downloads-sync";
import * as monitoring from "./backend/monitoring";
import * as serverSsh from "./backend/server-ssh";
import * as storageDrivers from "./backend/storage-drivers";
import * as storageFiles from "./backend/storage-files";
import * as storedSecrets from "./backend/stored-secrets";
import * as ticketItsm from "./backend/ticket-itsm";

export const zh: Record<string, string> = {
  ...ai.zh,
  ...authUser.zh,
  ...backupSystem.zh,
  ...commandTasks.zh,
  ...deployment.zh,
  ...downloadsSync.zh,
  ...monitoring.zh,
  ...serverSsh.zh,
  ...storageDrivers.zh,
  ...storageFiles.zh,
  ...storedSecrets.zh,
  ...ticketItsm.zh,
};

export const en: Record<string, string> = {
  ...ai.en,
  ...authUser.en,
  ...backupSystem.en,
  ...commandTasks.en,
  ...deployment.en,
  ...downloadsSync.en,
  ...monitoring.en,
  ...serverSsh.en,
  ...storageDrivers.en,
  ...storageFiles.en,
  ...storedSecrets.en,
  ...ticketItsm.en,
};
