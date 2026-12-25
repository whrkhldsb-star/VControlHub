/**
 * Which quick services can get fresh sign-in secrets by recreating their
 * container. Pure data: the card in the browser asks it too.
 *
 * Listed are the apps whose generated secret is applied every time the
 * container starts (an environment variable the app reads at boot) or by a
 * command run after start (AList). Apps that read it only on their first
 * initialisation (PhotoPrism, Halo) keep the old password in their data
 * directory: a new container would report a password that does not work.
 */
export const CREDENTIAL_RESET_SLUGS: readonly string[] = ["alist", "minio", "code-server", "n8n", "pihole"];

export function supportsCredentialReset(slug: string): boolean {
  return CREDENTIAL_RESET_SLUGS.includes(slug);
}
