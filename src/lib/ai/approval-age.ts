/** Every pending proposal needs a new assessment after the same interval, regardless of risk. */
export const HOSTED_APPROVAL_MAX_HOURS = 24;
export const HOSTED_APPROVAL_MAX_AGE_MS = HOSTED_APPROVAL_MAX_HOURS * 60 * 60 * 1000;

export function oldestConfirmableProposal(now = Date.now()) {
  return new Date(now - HOSTED_APPROVAL_MAX_AGE_MS);
}
