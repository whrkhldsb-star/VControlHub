import { AppError } from "@/lib/errors";
import { isAbortError } from "@/lib/errors/adapters";

export type SyncEndpoint = "source" | "target";

/** Preserve the job's endpoint in the existing run receipt, including on the reverse leg. */
export async function atSyncEndpoint<T>(endpoint: SyncEndpoint, operation: Promise<T>): Promise<T> {
	try {
		return await operation;
	} catch (error) {
		if (!(error instanceof Error) || error instanceof AppError || isAbortError(error)) throw error;
		throw new Error(`[${endpoint}] ${error.message}`, { cause: error });
	}
}
