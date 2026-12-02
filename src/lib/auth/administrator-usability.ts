import { isVerifiablePasswordHash } from "./password";
import { loginSchema } from "./schema";
import { canPassSecondFactor, type StoredSecondFactor } from "./two-factor-usability";

export type AdministratorLogin = StoredSecondFactor & { username: string; status: string; passwordHash: string };

/** The exact stored name must be reachable by the login lookup after trimming. */
export function isUsableAdministrator(user: AdministratorLogin): boolean {
  const name = loginSchema.shape.username.safeParse(user.username);
  return user.status === "ACTIVE" && name.success && name.data === user.username
    && isVerifiablePasswordHash(user.passwordHash) && canPassSecondFactor(user);
}
