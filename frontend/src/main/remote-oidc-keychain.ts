// NNTin fork: encrypts saved Authentik refresh tokens with the OS keychain,
// through Electron's safeStorage (Windows data protection, the macOS Keychain,
// a Linux secret service). The encryption itself is in remote-oidc-seal.ts;
// this file only connects it to Electron.
import { readFile } from "node:fs/promises";
import { app, safeStorage } from "electron";
import { holdsPlainRefreshToken, setRefreshTokenCipher, type StoredRemoteEntry } from "./remote-oidc-seal";
import { readRemotes, updateRemote } from "./remotes-store";

// The same rule cloud-auth.ts applies to the AO Cloud session. On Linux,
// safeStorage without a secret service falls back to a key that is the same on
// every machine ("basic_text"), which protects nothing.
function keychainAvailable(): boolean {
	if (!safeStorage.isEncryptionAvailable()) return false;
	if (process.platform !== "linux") return true;
	const backend = safeStorage.getSelectedStorageBackend();
	return backend !== "basic_text" && backend !== "unknown";
}

/** Encrypts the refresh tokens that are saved in plaintext, when the keychain is available. */
export async function sealSavedRefreshTokens(file: string): Promise<void> {
	if (!keychainAvailable()) return;
	let stored: StoredRemoteEntry[];
	try {
		stored = (JSON.parse(await readFile(file, "utf8")) as { remotes?: StoredRemoteEntry[] }).remotes ?? [];
	} catch {
		// No file yet, or one that readRemotes reports when hosts are listed.
		return;
	}
	const plain = new Set(stored.filter(holdsPlainRefreshToken).map((entry) => entry.url));
	if (plain.size === 0) return;
	for (const entry of await readRemotes(file)) {
		// Writing an entry back encrypts it.
		if (entry.oidc && plain.has(entry.url)) await updateRemote(file, entry.url, { oidc: entry.oidc });
	}
}

/** Encrypts refresh tokens from now on, and the ones already saved once the app is ready. */
export function protectRefreshTokens(file: string): void {
	setRefreshTokenCipher(() => keychainAvailable() ? {
		encrypt: (text) => safeStorage.encryptString(text).toString("base64"),
		decrypt: (sealed) => safeStorage.decryptString(Buffer.from(sealed, "base64")),
	} : null);
	void app.whenReady().then(() => sealSavedRefreshTokens(file)).catch((error: unknown) => {
		console.warn("[remotes] could not encrypt saved sign-ins", error);
	});
}
