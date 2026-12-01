// NNTin fork test support: a stand-in for the Authentik OIDC provider.
//
// The app's token manager (main/remote-credentials.ts) is a module singleton
// that captures `fetch` when it is first imported. A test that goes through it
// installs the provider before the code under test is imported:
//
//   const provider = await vi.hoisted(async () => (await import("./support/fake-provider")).installFakeProvider());
//
// Requests to the provider are answered here; every other request goes to the
// real fetch, so a test can still talk to its own local servers.

export const ISSUER = "https://auth.example/application/o/ao-remote/";
export const CLIENT_ID = "ao-remote";

const AUTHORIZE = "https://auth.example/authorize/";
const TOKEN = "https://auth.example/token/";

type TokenReply = { access_token: string; refresh_token?: string; expires_in?: number };

export type FakeProvider = {
	/** Every form posted to the token endpoint, oldest first. */
	forms: URLSearchParams[];
	/** The answer to the next authorization-code exchange. */
	grantCode(reply: TokenReply): void;
	/** The answer to a refresh with this refresh token. Any other refresh is refused. */
	grantRefresh(refreshToken: string, reply: TokenReply): void;
	/** The system browser: the user signs in and the provider redirects back to the app. */
	browser(authorizeUrl: string): Promise<void>;
	/** Forget grants and recorded forms between tests. */
	reset(): void;
	uninstall(): void;
};

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export function installFakeProvider(): FakeProvider {
	const realFetch = globalThis.fetch;
	const forms: URLSearchParams[] = [];
	const codes: TokenReply[] = [];
	const refreshes = new Map<string, TokenReply>();

	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === `${ISSUER}.well-known/openid-configuration`) {
			return json({ issuer: ISSUER, authorization_endpoint: AUTHORIZE, token_endpoint: TOKEN });
		}
		if (url === TOKEN) {
			const form = new URLSearchParams(String(init?.body));
			forms.push(form);
			const reply = form.get("grant_type") === "refresh_token"
				? refreshes.get(form.get("refresh_token") ?? "")
				: codes.shift();
			return reply ? json(reply) : json({ error: "invalid_grant" }, 400);
		}
		return realFetch(input, init);
	}) as typeof fetch;

	return {
		forms,
		grantCode: (reply) => void codes.push(reply),
		grantRefresh: (refreshToken, reply) => void refreshes.set(refreshToken, reply),
		browser: async (authorizeUrl) => {
			const authorize = new URL(authorizeUrl);
			const redirect = new URL(authorize.searchParams.get("redirect_uri") ?? "");
			redirect.searchParams.set("code", "the-code");
			redirect.searchParams.set("state", authorize.searchParams.get("state") ?? "");
			await realFetch(redirect);
		},
		reset: () => {
			forms.length = 0;
			codes.length = 0;
			refreshes.clear();
		},
		uninstall: () => {
			globalThis.fetch = realFetch;
		},
	};
}
