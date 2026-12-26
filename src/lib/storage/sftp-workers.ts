// A request that only needs a storage path or a job type should not initialize
// the job runner. The registry still needs a synchronous stop after startup.
type Worker = { start: () => Promise<unknown>; stop: () => void };

function lazyWorker(load: () => Promise<Worker>): Worker {
  let worker: Worker | undefined;
  return {
    async start() {
      worker = await load();
      return worker.start();
    },
    stop() {
      worker?.stop();
    },
  };
}

export const sftpSyncWorker = lazyWorker(async () => {
  const job = await import("./sftp-sync-job");
  return { start: job.startSftpSyncJobWorker, stop: job.stopSftpSyncJobWorkerForTests };
});

export const sftpStaleInventoryWorker = lazyWorker(async () => {
  const job = await import("./sftp-stale-inventory-job");
  return { start: job.startSftpStaleInventoryWorker, stop: job.stopSftpStaleInventoryWorkerForTests };
});
