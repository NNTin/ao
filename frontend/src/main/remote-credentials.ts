// NNTin fork: the Bearer credential for a saved remote host. Password hosts
// send their connection password; OIDC hosts send a short-lived access token
// from the shared token manager. main.ts wires persistence of rotated refresh
// tokens with configureRemoteTokens.
import { RemoteTokenManager, type OidcCredential } from "./remote-oidc";
import type { RemoteEntry } from "./remotes-store";

let persist: (url: string, credential: OidcCredential) => Promise<void> = async () => undefined;

export const remoteTokens = new RemoteTokenManager((url, credential) => persist(url, credential));

export function configureRemoteTokens(save: (url: string, credential: OidcCredential) => Promise<void>): void {
	persist = save;
}

/** The credential to send now (synchronous; may be "" while a token renews). */
export function currentBearer(entry: RemoteEntry): string {
	return entry.oidc ? remoteTokens.current(entry.url) : entry.password;
}

/** The credential to send, renewing an OIDC access token when needed. */
export async function bearerFor(entry: RemoteEntry): Promise<string> {
	return entry.oidc ? remoteTokens.ensure(entry.url, entry.oidc) : entry.password;
}
