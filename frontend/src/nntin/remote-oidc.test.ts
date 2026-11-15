import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { OidcSignInError, parseIdentityAuth, RemoteTokenManager, signIn, type OidcCredential } from "../main/remote-oidc";

// NNTin fork: the OIDC sign-in and the access-token manager (main/remote-oidc.ts).

const ISSUER = "https://auth.example/application/o/ao-remote/";

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A fake provider: discovery, and a token endpoint that records its forms. */
function provider(tokens: Array<Record<string, unknown>>) {
	const forms: URLSearchParams[] = [];
	const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url === `${ISSUER.replace(/\/$/, "")}/.well-known/openid-configuration`) {
			return json({ issuer: ISSUER, authorization_endpoint: "https://auth.example/authorize/", token_endpoint: "https://auth.example/token/" });
		}
		if (url === "https://auth.example/token/") {
			forms.push(new URLSearchParams(String(init?.body)));
			const next = tokens.shift();
			return next ? json(next) : json({ error: "invalid_grant" }, 400);
		}
		return new Response("not found", { status: 404 });
	});
	return { fetchImpl: fetchImpl as unknown as typeof fetch, forms };
}

describe("parseIdentityAuth", () => {
	it("reads an advertised OIDC sign-in", () => {
		expect(parseIdentityAuth({ hostId: "h", apiVersion: 1, auth: { type: "oidc", issuer: ISSUER, clientId: "ao-remote" } }))
			.toEqual({ type: "oidc", issuer: ISSUER, clientId: "ao-remote" });
	});
	it("ignores password hosts and unsafe values", () => {
		expect(parseIdentityAuth({ hostId: "h", apiVersion: 1 })).toBeNull();
		expect(parseIdentityAuth({ auth: { type: "oidc", issuer: "http://plain/", clientId: "x" } })).toBeNull();
		expect(parseIdentityAuth({ auth: { type: "oidc", issuer: ISSUER, clientId: "" } })).toBeNull();
		expect(parseIdentityAuth(null)).toBeNull();
	});
});

describe("signIn", () => {
	it("runs authorization code + PKCE through the loopback redirect", async () => {
		const { fetchImpl, forms } = provider([{ access_token: "at1", refresh_token: "rt1", expires_in: 600 }]);
		let authorizeUrl: URL | undefined;
		// The "browser": follow the authorize URL by calling the redirect with a code.
		const openExternal = vi.fn(async (href: string) => {
			authorizeUrl = new URL(href);
			const redirect = new URL(authorizeUrl.searchParams.get("redirect_uri")!);
			redirect.searchParams.set("code", "the-code");
			redirect.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
			const page = await fetch(redirect);
			expect(page.status).toBe(200);
		});

		const result = await signIn({ type: "oidc", issuer: ISSUER, clientId: "ao-remote" }, openExternal, fetchImpl);

		expect(result.credential).toEqual({ issuer: ISSUER, clientId: "ao-remote", refreshToken: "rt1" });
		expect(result.tokens.accessToken).toBe("at1");
		const params = authorizeUrl!.searchParams;
		expect(params.get("client_id")).toBe("ao-remote");
		expect(params.get("code_challenge_method")).toBe("S256");
		expect(params.get("scope")).toContain("offline_access");
		expect(params.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
		const form = forms[0]!;
		expect(form.get("grant_type")).toBe("authorization_code");
		expect(form.get("code")).toBe("the-code");
		expect(form.get("redirect_uri")).toBe(params.get("redirect_uri"));
		// The verifier sent to the token endpoint matches the challenge sent to the browser.
		const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
		expect(challenge).toBe(params.get("code_challenge"));
	});

	it("rejects a callback with the wrong state", async () => {
		const { fetchImpl } = provider([{ access_token: "at1", refresh_token: "rt1" }]);
		const openExternal = async (href: string) => {
			const redirect = new URL(new URL(href).searchParams.get("redirect_uri")!);
			redirect.searchParams.set("code", "the-code");
			redirect.searchParams.set("state", "forged");
			expect((await fetch(redirect)).status).toBe(400);
		};
		await expect(signIn({ type: "oidc", issuer: ISSUER, clientId: "ao-remote" }, openExternal, fetchImpl)).rejects.toBeInstanceOf(OidcSignInError);
	});

	it("times out when the browser never returns", async () => {
		const { fetchImpl } = provider([]);
		await expect(signIn({ type: "oidc", issuer: ISSUER, clientId: "ao-remote" }, async () => undefined, fetchImpl, 50))
			.rejects.toThrow("sign-in timed out");
	});
});

describe("RemoteTokenManager", () => {
	const credential = (): OidcCredential => ({ issuer: ISSUER, clientId: "ao-remote", refreshToken: "rt1" });

	it("refreshes ahead of expiry and saves rotated refresh tokens", async () => {
		let now = 1_000_000;
		const { fetchImpl, forms } = provider([
			{ access_token: "at2", refresh_token: "rt2", expires_in: 600 },
			{ access_token: "at3", expires_in: 600 },
		]);
		const persist = vi.fn(async () => undefined);
		const manager = new RemoteTokenManager(persist, fetchImpl, () => now);
		manager.remember("https://ao.example", { accessToken: "at1", expiresAt: now + 600_000 });
		const cred = credential();

		expect(manager.current("https://ao.example")).toBe("at1");
		expect(await manager.ensure("https://ao.example", cred)).toBe("at1");
		expect(forms).toHaveLength(0);

		now += 600_000 - 60_000; // inside the renewal margin
		expect(await manager.ensure("https://ao.example", cred)).toBe("at2");
		expect(forms[0]!.get("grant_type")).toBe("refresh_token");
		expect(forms[0]!.get("refresh_token")).toBe("rt1");
		expect(persist).toHaveBeenCalledWith("https://ao.example", { issuer: ISSUER, clientId: "ao-remote", refreshToken: "rt2" });

		// Without a new refresh token the saved one is kept and not rewritten.
		expect(await manager.refresh("https://ao.example", cred)).toBe("at3");
		expect(forms[1]!.get("refresh_token")).toBe("rt2");
		expect(persist).toHaveBeenCalledTimes(1);
	});

	it("shares one refresh between concurrent callers", async () => {
		const { fetchImpl, forms } = provider([{ access_token: "at2", expires_in: 600 }]);
		const manager = new RemoteTokenManager(async () => undefined, fetchImpl);
		const cred = credential();
		const [a, b] = await Promise.all([manager.ensure("u", cred), manager.ensure("u", cred)]);
		expect([a, b]).toEqual(["at2", "at2"]);
		expect(forms).toHaveLength(1);
	});

	it("reports an expired token as empty and fails when the refresh is refused", async () => {
		let now = 0;
		const { fetchImpl } = provider([]);
		const manager = new RemoteTokenManager(async () => undefined, fetchImpl, () => now);
		manager.remember("u", { accessToken: "at1", expiresAt: 1_000 });
		now = 2_000;
		expect(manager.current("u")).toBe("");
		await expect(manager.ensure("u", credential())).rejects.toThrow("token request failed: invalid_grant");
	});
});
