/** The browser and the JSON bridge send the same review receipt to the route that checks the live plan. */
const confirmations = [
  {
    kind: "purge", method: "DELETE", path: "/api/share-links",
    preview: { method: "GET", query: { previewPurge: "<same scope as query.purge>" } },
    when: "query.purge", acknowledgement: "allCustomers",
    revisionHeader: "x-purge-revision", acknowledgementHeader: "x-confirm-all-customers",
  },
  {
    kind: "mirror", method: "POST", path: "/api/sync-jobs/[id]/run",
    preview: { method: "POST", query: { preview: "1" } },
    when: "deleteOrphans", acknowledgement: "highLoss",
    revisionHeader: "x-mirror-revision", acknowledgementHeader: "x-mirror-high-loss",
  },
] as const;

export const [purgeConfirmation, mirrorConfirmation] = confirmations;
type Confirmation = (typeof confirmations)[number];

export function confirmationFor(method: string, path: string) {
  return confirmations.find(entry => entry.method === method && entry.path === path);
}

export function confirmationHeaders(entry: Confirmation, revision: string, acknowledged: boolean) {
  return {
    [entry.revisionHeader]: revision,
    [entry.acknowledgementHeader]: acknowledged ? "1" : "0",
  };
}

export function readConfirmation(entry: Confirmation, headers: Headers) {
  return {
    revision: headers.get(entry.revisionHeader) ?? "",
    acknowledged: headers.get(entry.acknowledgementHeader) === "1",
  };
}
