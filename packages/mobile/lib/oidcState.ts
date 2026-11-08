// NNTin fork: in-memory state of Authentik sign-ins, shared by the request
// helpers (bearer.ts) and the sign-in/refresh logic (oidc.ts). Pure, no native
// modules, so modules that build headers stay importable in tests.
type Access = { token: string; expiresAt: number };

const signedIn = new Set<string>();
const access = new Map<string, Access>();

export function markSignedIn(hostId: string, on: boolean): void {
	if (on) signedIn.add(hostId);
	else {
		signedIn.delete(hostId);
		access.delete(hostId);
	}
}

export function hasOidc(hostId: string | undefined): boolean {
	return !!hostId && signedIn.has(hostId);
}

export function setAccessToken(hostId: string, token: string, expiresAt: number): void {
	access.set(hostId, { token, expiresAt });
}

export function accessTokenEntry(hostId: string): Access | undefined {
	return access.get(hostId);
}

/**
 * The access token to send now, or "" when there is none. Callers then send no
 * Authorization header at all: the daemon counts invalid tokens toward its
 * lockout, but not a missing one.
 */
export function currentAccessToken(hostId: string | undefined): string {
	if (!hostId) return "";
	const current = access.get(hostId);
	return current && current.expiresAt > Date.now() ? current.token : "";
}
