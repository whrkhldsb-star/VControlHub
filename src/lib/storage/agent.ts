/** File Agent protocol, write fences and recovery, independent of the storage driver registry. */
export {
  agentPublishGuard,
  countLostFileWrites,
  hasRunningFileWrite,
  pairFileShare,
  parseFileCredential,
  pollFileAgent,
  resolveLostFileWrites,
  resolveOrphanedFileWrites,
  sweepExpiredFileAgentCalls,
} from "./agent-file-queue";
