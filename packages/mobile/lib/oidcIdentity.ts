// NNTin fork: the sign-in method a machine advertises in its public identity
// probe (GET /api/v1/identity -> auth). Pure, no native modules.
export type OidcHostAuth = { type: "oidc"; issuer: string; clientId: string };

/** Reads the host's advertised sign-in method; null for password hosts. */
export function parseIdentityAuth(body: unknown): OidcHostAuth | null {
	const auth = (body as { auth?: { type?: unknown; issuer?: unknown; clientId?: unknown } } | null)?.auth;
	if (!auth || auth.type !== "oidc") return null;
	if (typeof auth.issuer !== "string" || !auth.issuer.startsWith("https://")) return null;
	if (typeof auth.clientId !== "string" || auth.clientId === "") return null;
	return { type: "oidc", issuer: auth.issuer, clientId: auth.clientId };
}
