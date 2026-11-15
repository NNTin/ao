// NNTin fork: sign in to a remote AO host with its OIDC provider (Authentik)
// instead of a connection password. See docs/nntin/authentik-remote-auth.md.
//
// A host advertises OIDC in its unauthenticated identity probe
// (GET /api/v1/identity -> auth: { type: "oidc", issuer, clientId }). The app
// runs the authorization code flow with PKCE in the system browser and a
// loopback redirect (RFC 8252), keeps the refresh token in remotes.json (0600,
// like connection passwords) and the access token in memory only.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type OidcHostAuth = { type: "oidc"; issuer: string; clientId: string };

/** What a saved host keeps: where to sign in, and the long-lived credential. */
export type OidcCredential = {
	issuer: string;
	clientId: string;
	/** Decrypted in memory; encrypted in remotes.json when the OS keychain is available (remote-oidc-seal.ts). */
	refreshToken: string;
	/** An encrypted refresh token this launch could not decrypt, kept so a write does not lose it. */
	sealedRefreshToken?: string;
};

type TokenSet = { accessToken: string; expiresAt: number; refreshToken?: string };

type FetchImpl = typeof fetch;
type OpenExternal = (url: string) => Promise<void>;

const SCOPE = "openid profile email offline_access";
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
// Renew when less than this is left, so a request never carries a token that
// expires in flight (the daemon also closes connections whose token expired).
const RENEW_MARGIN_MS = 90_000;

export class OidcSignInError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OidcSignInError";
	}
}

/** Reads the host's advertised sign-in method; null for password hosts. */
export function parseIdentityAuth(body: unknown): OidcHostAuth | null {
	const auth = (body as { auth?: { type?: unknown; issuer?: unknown; clientId?: unknown } } | null)?.auth;
	if (!auth || auth.type !== "oidc") return null;
	if (typeof auth.issuer !== "string" || !auth.issuer.startsWith("https://")) return null;
	if (typeof auth.clientId !== "string" || auth.clientId === "") return null;
	return { type: "oidc", issuer: auth.issuer, clientId: auth.clientId };
}

type Endpoints = { authorization: string; token: string };

async function discover(issuer: string, fetchImpl: FetchImpl): Promise<Endpoints> {
	const response = await fetchImpl(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw new OidcSignInError(`sign-in provider discovery failed (${response.status})`);
	const body = (await response.json()) as { issuer?: string; authorization_endpoint?: string; token_endpoint?: string };
	if (body.issuer !== issuer) throw new OidcSignInError("sign-in provider issuer does not match the host");
	for (const endpoint of [body.authorization_endpoint, body.token_endpoint]) {
		if (typeof endpoint !== "string" || !endpoint.startsWith("https://")) throw new OidcSignInError("sign-in provider endpoints must use https");
	}
	return { authorization: body.authorization_endpoint!, token: body.token_endpoint! };
}

const base64url = (buffer: Buffer) => buffer.toString("base64url");

async function tokenRequest(endpoint: string, form: Record<string, string>, fetchImpl: FetchImpl): Promise<TokenSet> {
	const response = await fetchImpl(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams(form).toString(),
		redirect: "error",
		signal: AbortSignal.timeout(15_000),
	});
	const body = (await response.json().catch(() => ({}))) as {
		access_token?: string; expires_in?: number; refresh_token?: string; error?: string;
	};
	if (!response.ok || typeof body.access_token !== "string") {
		throw new OidcSignInError(`token request failed: ${body.error ?? response.status}`);
	}
	return {
		accessToken: body.access_token,
		expiresAt: Date.now() + Math.max(60, body.expires_in ?? 300) * 1000,
		refreshToken: body.refresh_token,
	};
}

const DONE_PAGE = `<!doctype html><meta charset="utf-8"><title>AO</title>
<body style="font-family:system-ui;margin:3rem;max-width:32rem">
<h1 style="font-size:1.25rem">Signed in</h1><p>You can close this tab and return to AO.</p></body>`;

const FAILED_PAGE = `<!doctype html><meta charset="utf-8"><title>AO</title>
<body style="font-family:system-ui;margin:3rem;max-width:32rem">
<h1 style="font-size:1.25rem">Sign-in failed</h1><p>Return to AO and try again.</p></body>`;

/**
 * Authorization code + PKCE in the system browser. Resolves with the refresh
 * token (stored) and the first access token (kept in memory).
 */
export async function signIn(
	auth: OidcHostAuth,
	openExternal: OpenExternal,
	fetchImpl: FetchImpl = fetch,
	timeoutMs = SIGN_IN_TIMEOUT_MS,
): Promise<{ credential: OidcCredential; tokens: TokenSet }> {
	const endpoints = await discover(auth.issuer, fetchImpl);
	const verifier = base64url(randomBytes(32));
	const challenge = base64url(createHash("sha256").update(verifier).digest());
	const state = base64url(randomBytes(16));

	let server: Server | undefined;
	try {
		const code = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
			const timer = setTimeout(() => reject(new OidcSignInError("sign-in timed out")), timeoutMs);
			let redirectUri = "";
			server = createServer((req, res) => {
				const url = new URL(req.url ?? "/", "http://127.0.0.1");
				if (url.pathname !== "/callback") {
					res.writeHead(404).end();
					return;
				}
				const returned = url.searchParams.get("code");
				const ok = url.searchParams.get("state") === state && returned;
				res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
				res.end(ok ? DONE_PAGE : FAILED_PAGE);
				clearTimeout(timer);
				if (ok) resolve({ code: returned, redirectUri });
				else reject(new OidcSignInError(url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "sign-in was not completed"));
			});
			server.on("error", (error) => { clearTimeout(timer); reject(error); });
			server.listen(0, "127.0.0.1", () => {
				const { port } = server!.address() as AddressInfo;
				redirectUri = `http://127.0.0.1:${port}/callback`;
				const authorize = new URL(endpoints.authorization);
				authorize.search = new URLSearchParams({
					response_type: "code",
					client_id: auth.clientId,
					redirect_uri: redirectUri,
					scope: SCOPE,
					state,
					code_challenge: challenge,
					code_challenge_method: "S256",
				}).toString();
				openExternal(authorize.href).catch((error: unknown) => { clearTimeout(timer); reject(error); });
			});
		});
		const tokens = await tokenRequest(endpoints.token, {
			grant_type: "authorization_code",
			code: code.code,
			redirect_uri: code.redirectUri,
			client_id: auth.clientId,
			code_verifier: verifier,
		}, fetchImpl);
		if (!tokens.refreshToken) throw new OidcSignInError("the sign-in provider issued no refresh token (offline_access)");
		return { credential: { issuer: auth.issuer, clientId: auth.clientId, refreshToken: tokens.refreshToken }, tokens };
	} finally {
		server?.close();
	}
}

/**
 * Access tokens per saved host. `current` is synchronous because the proxy
 * builds request headers synchronously; `ensure` refreshes ahead of expiry, and
 * a timer keeps tokens fresh while a host stays connected.
 */
export class RemoteTokenManager {
	private readonly tokens = new Map<string, TokenSet>();
	private readonly refreshing = new Map<string, Promise<string>>();
	private readonly endpoints = new Map<string, Promise<Endpoints>>();

	constructor(
		private readonly persist: (url: string, credential: OidcCredential) => Promise<void>,
		private readonly fetchImpl: FetchImpl = fetch,
		private readonly now: () => number = Date.now,
	) {}

	/** Seed the manager right after a sign-in. */
	remember(url: string, tokens: TokenSet): void {
		this.tokens.set(url, tokens);
	}

	forget(url: string): void {
		this.tokens.delete(url);
	}

	current(url: string): string {
		const tokens = this.tokens.get(url);
		return tokens && tokens.expiresAt > this.now() ? tokens.accessToken : "";
	}

	/** A valid access token, refreshed when it is close to expiry. */
	async ensure(url: string, credential: OidcCredential): Promise<string> {
		const tokens = this.tokens.get(url);
		if (tokens && tokens.expiresAt - this.now() > RENEW_MARGIN_MS) return tokens.accessToken;
		return this.refresh(url, credential);
	}

	/** Refresh now (e.g. after a 401). Concurrent callers share one request. */
	refresh(url: string, credential: OidcCredential): Promise<string> {
		const pending = this.refreshing.get(url);
		if (pending) return pending;
		const run = (async () => {
			// Encrypted by another keychain, so there is nothing to send the provider.
			if (!credential.refreshToken) throw new OidcSignInError("the saved sign-in cannot be read on this computer; sign in again");
			let endpoints = this.endpoints.get(credential.issuer);
			if (!endpoints) {
				endpoints = discover(credential.issuer, this.fetchImpl);
				this.endpoints.set(credential.issuer, endpoints);
				endpoints.catch(() => this.endpoints.delete(credential.issuer));
			}
			const next = await tokenRequest((await endpoints).token, {
				grant_type: "refresh_token",
				refresh_token: credential.refreshToken,
				client_id: credential.clientId,
				scope: SCOPE,
			}, this.fetchImpl);
			this.tokens.set(url, next);
			if (next.refreshToken && next.refreshToken !== credential.refreshToken) {
				credential.refreshToken = next.refreshToken;
				await this.persist(url, { ...credential });
			}
			return next.accessToken;
		})();
		this.refreshing.set(url, run);
		return run.finally(() => this.refreshing.delete(url));
	}

	/** Keep a connected host's token fresh; returns a stop function. */
	keepFresh(url: string, credential: OidcCredential, every = 30_000): () => void {
		const timer = setInterval(() => {
			void this.ensure(url, credential).catch(() => undefined);
		}, every);
		timer.unref?.();
		return () => clearInterval(timer);
	}
}
