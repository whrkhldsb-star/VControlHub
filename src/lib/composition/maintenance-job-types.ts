import { EXTRACTION_INTENT_JOB_TYPE } from "@/lib/files/extraction-journal";
import { WORKER_DESCRIPTIONS, type WorkerDescription } from "@/lib/workers/definitions";

const typesOf = (worker: WorkerDescription) => [...worker.jobTypes, ...(worker.formerJobTypes ?? [])];

/** The types the workers consume, and the extraction journal's, whose rows are kept rather than claimed. */
export const KNOWN_JOB_TYPES: ReadonlySet<string> = new Set([...WORKER_DESCRIPTIONS.flatMap(typesOf), EXTRACTION_INTENT_JOB_TYPE]);

/** High-frequency types whose own workers do not prune COMPLETED history. */
export const MAINTENANCE_PRUNE_COMPLETED_TYPES = WORKER_DESCRIPTIONS.filter(worker => worker.pruneCompleted).flatMap(typesOf);
