const statusLabelKeys: Record<string, string> = {
  available: "qsPage.statusAvailable",
  // Queued by this page, not yet taken by the worker (the page's own status: the catalog has no row yet).
  queued: "qsPage.statusQueued",
  installing: "qsPage.statusInstalling",
  running: "qsPage.statusRunning",
  stopped: "qsPage.statusStopped",
  error: "qsPage.statusError",
};

export function quickServiceStatusLabel(t: (key: string) => string, status: string) {
  const key = statusLabelKeys[status];
  return key ? t(key) : status;
}
