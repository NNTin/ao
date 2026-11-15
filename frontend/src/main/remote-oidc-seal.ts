// NNTin fork: the Authentik refresh token is encrypted in remotes.json.
//
// A refresh token keeps a computer signed in for 30 days, so the file's 0600
// mode is not enough protection for it. remotes-store.ts passes every entry
// through here on its way to and from disk: with a cipher the token is stored
// encrypted, without one it stays in plaintext, and the app only ever holds it
// decrypted in memory. remote-oidc-keychain.ts supplies the cipher (the OS
// keychain, through Electron).
//
// Upstream encrypts saved passwords the same way from v0.15.0; the
// nntin-upstream-merge skill says how the two meet in a merge.
import type { OidcCredential } from "./remote-oidc";
import type { RemoteEntry } from "./remotes-store";

export type RefreshTokenCipher = { encrypt(plain: string): string; decrypt(sealed: string): string };

// Resolved on every read and write: the OS keychain may only be usable once the app is ready.
let currentCipher: () => RefreshTokenCipher | null = () => null;

/** Refresh tokens are encrypted with the cipher this returns; null keeps them in plaintext. */
export function setRefreshTokenCipher(resolve: () => RefreshTokenCipher | null): void {
	currentCipher = resolve;
}

/** A sign-in as remotes.json holds it: the refresh token in plaintext or encrypted, never both. */
export type StoredOidc = Omit<OidcCredential, "refreshToken"> & { refreshToken?: string };
export type StoredRemoteEntry = Omit<RemoteEntry, "oidc"> & { oidc?: StoredOidc };

/** Whether the entry's refresh token is on disk in plaintext. */
export function holdsPlainRefreshToken(stored: StoredRemoteEntry): boolean {
	return Boolean(stored.oidc?.refreshToken);
}

/** The entry as it is written to disk. */
export function sealRefreshToken(entry: RemoteEntry): StoredRemoteEntry {
	if (!entry.oidc) return entry;
	const { refreshToken, sealedRefreshToken, ...oidc } = entry.oidc;
	if (refreshToken) {
		const cipher = currentCipher();
		return { ...entry, oidc: cipher ? { ...oidc, sealedRefreshToken: cipher.encrypt(refreshToken) } : { ...oidc, refreshToken } };
	}
	// Nothing was decrypted this launch: write back what the file already held.
	return { ...entry, oidc: sealedRefreshToken ? { ...oidc, sealedRefreshToken } : { ...oidc, refreshToken } };
}

/** The entry as the app uses it. */
export function openRefreshToken(stored: StoredRemoteEntry): RemoteEntry {
	// A password host has nothing to decrypt and is returned as it was read.
	if (!stored.oidc) return stored as RemoteEntry;
	const { refreshToken, sealedRefreshToken, ...oidc } = stored.oidc;
	if (sealedRefreshToken === undefined) return { ...stored, oidc: { ...oidc, refreshToken: refreshToken ?? "" } };
	const cipher = currentCipher();
	if (cipher) {
		try {
			return { ...stored, oidc: { ...oidc, refreshToken: cipher.decrypt(sealedRefreshToken) } };
		} catch {
			// Encrypted by another keychain; keep it and let the host ask for a new sign-in.
		}
	}
	return { ...stored, oidc: { ...oidc, refreshToken: "", sealedRefreshToken } };
}
