import { currentAccessToken, hasOidc } from "./oidcState";

/**
 * The Authorization header for a machine. NNTin fork: a machine that signs in
 * with Authentik sends its access token (or nothing while none is valid);
 * others send the connection password.
 */
export function bearerHeader(cfg: { password: string; hostId?: string }): Record<string, string> {
	if (hasOidc(cfg.hostId)) {
		const token = currentAccessToken(cfg.hostId);
		return token ? { Authorization: `Bearer ${token}` } : {};
	}
	return cfg.password ? { Authorization: `Bearer ${cfg.password}` } : {};
}
