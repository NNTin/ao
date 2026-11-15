import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// NNTin fork: the phone's Authentik sign-in (lib/oidc.ts): authorization code
// with PKCE in the system browser, the refresh token in the device keystore
// per machine, and access tokens renewed in memory.

const secure = vi.hoisted(() => new Map<string, string>());
const browser = vi.hoisted(() => ({ openAuthSessionAsync: vi.fn() }));

vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(async (key: string) => secure.get(key) ?? null),
	setItemAsync: vi.fn(async (key: string, value: string) => void secure.set(key, value)),
	deleteItemAsync: vi.fn(async (key: string) => void secure.delete(key)),
}));
vi.mock("expo-web-browser", () => browser);
vi.mock("expo-crypto", async () => {
	const crypto = await import("node:crypto");
	return {
		CryptoDigestAlgorithm: { SHA256: "SHA-256" },
		CryptoEncoding: { BASE64: "base64" },
		getRandomBytes: (length: number) => new Uint8Array(crypto.randomBytes(length)),
		digestStringAsync: async (_algorithm: string, value: string) => crypto.createHash("sha256").update(value).digest("base64"),
	};
});

const ISSUER = "https://auth.example/application/o/ao-remote/";
const AUTH = { type: "oidc", issuer: ISSUER, clientId: "ao-remote" } as const;
const REDIRECT = "ao-nntin://auth/callback";
const START = new Date("2026-11-15T12:00:00Z");

type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Authentik: discovery, and a token endpoint that answers from a queue and records its forms. */
function provider(replies: TokenReply[], discovery?: Record<string, string>) {
	const forms: URLSearchParams[] = [];
	const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url === `${ISSUER}.well-known/openid-configuration`) {
			return json(discovery ?? { issuer: ISSUER, authorization_endpoint: "https://auth.example/authorize/", token_endpoint: "https://auth.example/token/" });
		}
		if (url === "https://auth.example/token/") {
			forms.push(new URLSearchParams(String(init?.body)));
			const next = replies.shift();
			return next?.access_token ? json(next) : json(next ?? { error: "invalid_grant" }, 400);
		}
		return new Response("not found", { status: 404 });
	});
	vi.stubGlobal("fetch", fetchMock);
	return { forms, replies };
}

/** The system browser: the user signs in and the provider redirects back to the app. */
function userSignsIn(callback: (state: string) => string = (state) => `${REDIRECT}?code=the-code&state=${state}`) {
	browser.openAuthSessionAsync.mockImplementation(async (authorizeUrl: string) => ({
		type: "success",
		url: callback(new URL(authorizeUrl).searchParams.get("state") ?? ""),
	}));
}

function savedSignIn(hostId: string, refreshToken: string): void {
	secure.set(`ao.oidc.${hostId}`, JSON.stringify({ issuer: ISSUER, clientId: "ao-remote", refreshToken }));
	secure.set("ao.oidc.hosts", JSON.stringify([hostId]));
}

const storedRefreshToken = (hostId: string) => (JSON.parse(secure.get(`ao.oidc.${hostId}`) ?? "{}") as { refreshToken?: string }).refreshToken;

// lib/oidc.ts keeps its sign-ins in module state: every test starts with a
// freshly loaded module, as the app does on launch.
const load = async () => ({ oidc: await import("../lib/oidc"), bearer: await import("../lib/bearer") });

beforeEach(() => {
	secure.clear();
	browser.openAuthSessionAsync.mockReset();
	vi.resetModules();
	// The module renews tokens on a 30-second timer.
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("signInToHost", () => {
	it("signs in with PKCE through the app's own redirect and keeps the refresh token in the keystore", async () => {
		const { forms } = provider([{ access_token: "at1", refresh_token: "rt1", expires_in: 600 }]);
		userSignsIn();
		const { oidc, bearer } = await load();

		await expect(oidc.signInToHost("h_nuc", AUTH)).resolves.toBe(true);

		const [authorizeUrl, redirect] = browser.openAuthSessionAsync.mock.calls[0]!;
		expect(redirect).toBe(REDIRECT);
		expect(oidc.OIDC_REDIRECT_URI).toBe(REDIRECT);
		const authorize = new URL(authorizeUrl as string);
		expect(`${authorize.origin}${authorize.pathname}`).toBe("https://auth.example/authorize/");
		expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
			response_type: "code", client_id: "ao-remote", redirect_uri: REDIRECT, code_challenge_method: "S256",
		});
		expect(authorize.searchParams.get("scope")).toContain("offline_access");
		const form = forms[0]!;
		expect(Object.fromEntries(form)).toMatchObject({ grant_type: "authorization_code", code: "the-code", redirect_uri: REDIRECT, client_id: "ao-remote" });
		// The verifier sent to the token endpoint matches the challenge sent to the browser.
		expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(authorize.searchParams.get("code_challenge"));

		expect(storedRefreshToken("h_nuc")).toBe("rt1");
		expect(JSON.parse(secure.get("ao.oidc.hosts")!)).toEqual(["h_nuc"]);
		// The access token stays in memory.
		expect([...secure.values()].join()).not.toContain("at1");
		expect(bearer.bearerHeader({ password: "", hostId: "h_nuc" })).toEqual({ Authorization: "Bearer at1" });
	});

	it("does nothing when the user closes the browser", async () => {
		const { forms } = provider([]);
		browser.openAuthSessionAsync.mockResolvedValue({ type: "cancel" });
		const { oidc } = await load();

		await expect(oidc.signInToHost("h_nuc", AUTH)).resolves.toBe(false);

		expect(forms).toEqual([]);
		expect(secure.size).toBe(0);
		expect(oidc.hasOidc("h_nuc")).toBe(false);
	});

	it.each([
		["a response for another sign-in", (_state: string) => `${REDIRECT}?code=the-code&state=forged`, "The sign-in response could not be verified."],
		["a response to another address", (state: string) => `ao-nntin://elsewhere/callback?code=the-code&state=${state}`, "The sign-in response could not be verified."],
		["a refusal from the provider", (state: string) => `${REDIRECT}?error=access_denied&error_description=Not%20in%20ao-users&state=${state}`, "Not in ao-users"],
		["a response without a code", (state: string) => `${REDIRECT}?state=${state}`, "Sign-in did not return a code."],
	])("rejects %s", async (_name, callback, message) => {
		const { forms } = provider([{ access_token: "at1", refresh_token: "rt1" }]);
		userSignsIn(callback);
		const { oidc } = await load();

		await expect(oidc.signInToHost("h_nuc", AUTH)).rejects.toThrow(message);

		expect(forms).toEqual([]);
		expect(secure.size).toBe(0);
	});

	it("refuses a sign-in that cannot be renewed", async () => {
		provider([{ access_token: "at1" }]);
		userSignsIn();
		const { oidc } = await load();
		await expect(oidc.signInToHost("h_nuc", AUTH)).rejects.toThrow("The sign-in provider issued no refresh token.");
		expect(secure.size).toBe(0);
	});

	it.each([
		["names another issuer", { issuer: "https://evil.example/", authorization_endpoint: "https://evil.example/authorize/", token_endpoint: "https://evil.example/token/" }, "Sign-in provider does not match the machine."],
		["is not served over HTTPS", { issuer: ISSUER, authorization_endpoint: "http://auth.example/authorize/", token_endpoint: "https://auth.example/token/" }, "Sign-in provider endpoints must use HTTPS."],
	])("does not open the browser when the provider %s", async (_name, discovery, message) => {
		provider([], discovery);
		const { oidc } = await load();
		await expect(oidc.signInToHost("h_nuc", AUTH)).rejects.toThrow(message);
		expect(browser.openAuthSessionAsync).not.toHaveBeenCalled();
	});
});

describe("saved sign-ins", () => {
	it("are loaded when the app starts, with a fresh access token and the rotated refresh token saved", async () => {
		savedSignIn("h_nuc", "rt1");
		const { forms } = provider([{ access_token: "at2", refresh_token: "rt2", expires_in: 600 }]);
		const { oidc, bearer } = await load();

		await oidc.initOidc();

		expect(Object.fromEntries(forms[0]!)).toMatchObject({ grant_type: "refresh_token", refresh_token: "rt1", client_id: "ao-remote" });
		expect(bearer.bearerHeader({ password: "", hostId: "h_nuc" })).toEqual({ Authorization: "Bearer at2" });
		expect(storedRefreshToken("h_nuc")).toBe("rt2");
		// Loading again does not sign in twice.
		await oidc.initOidc();
		expect(forms).toHaveLength(1);
	});

	it("never block the app from starting, and send no password while the provider is unreachable", async () => {
		savedSignIn("h_nuc", "rt1");
		vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
		const { oidc, bearer } = await load();

		await expect(oidc.initOidc()).resolves.toBeUndefined();

		expect(oidc.hasOidc("h_nuc")).toBe(true);
		expect(bearer.bearerHeader({ password: "leftover", hostId: "h_nuc" })).toEqual({});
	});

	it("are renewed in the background before the access token expires", async () => {
		savedSignIn("h_nuc", "rt1");
		const { forms } = provider([
			{ access_token: "at2", expires_in: 600 },
			{ access_token: "at3", expires_in: 600 },
		]);
		const { oidc } = await load();
		await oidc.initOidc();
		expect(oidc.currentAccessToken("h_nuc")).toBe("at2");

		// Nothing to do while the token has time left.
		await vi.advanceTimersByTimeAsync(8 * 60_000);
		expect(forms).toHaveLength(1);
		// Inside the last 90 seconds the next tick renews it.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(forms).toHaveLength(2);
		expect(oidc.currentAccessToken("h_nuc")).toBe("at3");
	});

	it("share one renewal between concurrent requests", async () => {
		savedSignIn("h_nuc", "rt1");
		const { forms } = provider([{ access_token: "at2", expires_in: 600 }, { access_token: "at3", expires_in: 600 }]);
		const { oidc } = await load();
		await oidc.initOidc();
		vi.setSystemTime(START.getTime() + 9 * 60_000);

		await expect(Promise.all([oidc.ensureAccessToken("h_nuc"), oidc.ensureAccessToken("h_nuc")])).resolves.toEqual(["at3", "at3"]);

		expect(forms).toHaveLength(2);
	});

	it("ask the user to sign in again once the refresh token is refused", async () => {
		savedSignIn("h_nuc", "rt1");
		provider([]);
		const { oidc } = await load();
		await oidc.initOidc();
		await expect(oidc.ensureAccessToken("h_nuc")).rejects.toThrow("Your sign-in has expired. Sign in again.");
		await expect(oidc.ensureAccessToken("h_unknown")).rejects.toThrow("This machine has no sign-in.");
	});

	it("are deleted with forgetOidc, after which the machine uses its password again", async () => {
		savedSignIn("h_nuc", "rt1");
		provider([{ access_token: "at2", expires_in: 600 }]);
		const { oidc, bearer } = await load();
		await oidc.initOidc();

		await oidc.forgetOidc("h_nuc");

		expect(secure.has("ao.oidc.h_nuc")).toBe(false);
		expect(JSON.parse(secure.get("ao.oidc.hosts")!)).toEqual([]);
		expect(oidc.hasOidc("h_nuc")).toBe(false);
		expect(bearer.bearerHeader({ password: "pw", hostId: "h_nuc" })).toEqual({ Authorization: "Bearer pw" });
	});
});
