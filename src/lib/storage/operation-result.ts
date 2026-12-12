/** The backing store may have changed even though the operation failed. */
export class FileOperationUncertainError extends Error {}

/** Keep the operation's payload and status together until the route builds the response. */
export function storageResult<T>(body: T, status = 200) {
  return { body, status };
}
