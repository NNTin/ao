// NNTin fork: sign in to an AO host with its OIDC provider (Authentik)
// instead of a connection password. See docs/nntin/authentik-remote-auth.md.
//
// A host advertises OIDC in its public identity probe (GET /api/v1/identity ->
// auth: { type: "oidc", issuer, clientId }). Sign-in is the authorization code
// flow with PKCE in the system browser, returning to ao-nntin://auth/callback.
// Per machine (keyed by its stable host id) the refresh token lives in the
// device keystore; access tokens live in memory and are renewed ahead of expiry.
import * as SecureStore from "expo-secure-store";
import { AoError } from "../../shared/telemetry/ao-error";
import type { OidcHostAuth } from "./oidcIdentity";
import { accessTokenEntry, markSignedIn, setAccessToken } from "./oidcState";
import { request } from "./request";

export { parseIdentityAuth, type OidcHostAuth } from "./oidcIdentity";
export { currentAccessToken, hasOidc } from "./oidcState";
// expo-crypto and expo-web-browser are loaded only when signing in: they pull in
// react-native, which every module importing config.ts would otherwise load.

export const OIDC_REDIRECT_URI = "ao-nntin://auth/callback";
const SCOPE = "openid profile email offline_access";
const INDEX_KEY = "ao.oidc.hosts";
const RENEW_MARGIN_MS = 90_000;

type Credential = { issuer: string; clientId: string; refreshToken: string };

const credentials = new Map<string, Credential>();
const refreshing = new Map<string, Promise<string>>();
let loaded: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const credentialKey = (hostId: string) => `ao.oidc.${hostId.replace(/[^A-Za-z0-9._-]/g, "_")}`;

/** Load saved sign-ins from the keystore (once) and start renewing tokens. */
export function initOidc(): Promise<void> {
	loaded ??= (async () => {
		const index = JSON.parse((await SecureStore.getItemAsync(INDEX_KEY)) ?? "[]") as string[];
		for (const hostId of index) {
			const raw = await SecureStore.getItemAsync(credentialKey(hostId));
			if (raw) {
				credentials.set(hostId, JSON.parse(raw) as Credential);
				markSignedIn(hostId, true);
			}
		}
		await Promise.all([...credentials.keys()].map((hostId) => ensureAccessToken(hostId).catch(() => "")));
		timer ??= setInterval(() => {
			for (const hostId of credentials.keys()) void ensureAccessToken(hostId).catch(() => "");
		}, 30_000);
	})().catch(() => undefined);
	return loaded;
}

type Endpoints = { authorization: string; token: string };
const endpointCache = new Map<string, Promise<Endpoints>>();

function discover(issuer: string): Promise<Endpoints> {
	let pending = endpointCache.get(issuer);
	if (!pending) {
		pending = request(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {}, async (response) => {
			if (!response.ok) throw new AoError("OIDC_DISCOVERY_FAILED", `Sign-in provider discovery failed (${response.status}).`);
			const body = (await response.json()) as { issuer?: string; authorization_endpoint?: string; token_endpoint?: string };
			if (body.issuer !== issuer) throw new AoError("OIDC_ISSUER_MISMATCH", "Sign-in provider does not match the machine.");
			if (!body.authorization_endpoint?.startsWith("https://") || !body.token_endpoint?.startsWith("https://")) {
				throw new AoError("OIDC_INSECURE_ENDPOINT", "Sign-in provider endpoints must use HTTPS.");
			}
			return { authorization: body.authorization_endpoint, token: body.token_endpoint };
		});
		endpointCache.set(issuer, pending);
		pending.catch(() => endpointCache.delete(issuer));
	}
	return pending;
}

async function tokenRequest(endpoint: string, form: Record<string, string>) {
	return request(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams(form).toString(),
	}, async (response) => {
		const body = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
		if (!response.ok || !body.access_token) {
			throw new AoError(body.error === "invalid_grant" ? "OIDC_SIGN_IN_EXPIRED" : "OIDC_TOKEN_REQUEST_FAILED", body.error === "invalid_grant" ? "Your sign-in has expired. Sign in again." : "Sign-in failed. Try again.");
		}
		return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: Date.now() + Math.max(60, body.expires_in ?? 300) * 1000 };
	});
}

async function saveCredential(hostId: string, credential: Credential): Promise<void> {
	credentials.set(hostId, credential);
	markSignedIn(hostId, true);
	await SecureStore.setItemAsync(credentialKey(hostId), JSON.stringify(credential));
	await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify([...credentials.keys()]));
}

/** Forget a machine's sign-in (when the machine is removed). */
export async function forgetOidc(hostId: string): Promise<void> {
	credentials.delete(hostId);
	markSignedIn(hostId, false);
	await SecureStore.deleteItemAsync(credentialKey(hostId));
	await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify([...credentials.keys()]));
}

/** A valid access token for the machine, renewed when it is close to expiry. */
export function ensureAccessToken(hostId: string): Promise<string> {
	const current = accessTokenEntry(hostId);
	if (current && current.expiresAt - Date.now() > RENEW_MARGIN_MS) return Promise.resolve(current.token);
	const pending = refreshing.get(hostId);
	if (pending) return pending;
	const credential = credentials.get(hostId);
	if (!credential) return Promise.reject(new AoError("OIDC_NOT_SIGNED_IN", "This machine has no sign-in."));
	const run = (async () => {
		const endpoints = await discover(credential.issuer);
		const next = await tokenRequest(endpoints.token, {
			grant_type: "refresh_token",
			refresh_token: credential.refreshToken,
			client_id: credential.clientId,
			scope: SCOPE,
		});
		setAccessToken(hostId, next.accessToken, next.expiresAt);
		if (next.refreshToken && next.refreshToken !== credential.refreshToken) {
			await saveCredential(hostId, { ...credential, refreshToken: next.refreshToken });
		}
		return next.accessToken;
	})();
	refreshing.set(hostId, run);
	return run.finally(() => refreshing.delete(hostId));
}

function base64url(base64: string): string {
	return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomString(Crypto: typeof import("expo-crypto")): string {
	return Array.from(Crypto.getRandomBytes(32), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Sign in to the machine's provider in the system browser and remember the
 * result. Returns false when the user closes the browser.
 */
export async function signInToHost(hostId: string, auth: OidcHostAuth): Promise<boolean> {
	const [Crypto, WebBrowser] = await Promise.all([import("expo-crypto"), import("expo-web-browser")]);
	const endpoints = await discover(auth.issuer);
	const verifier = randomString(Crypto);
	const state = randomString(Crypto);
	const challenge = base64url(await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 }));
	const url = new URL(endpoints.authorization);
	for (const [key, value] of Object.entries({
		response_type: "code",
		client_id: auth.clientId,
		redirect_uri: OIDC_REDIRECT_URI,
		scope: SCOPE,
		state,
		code_challenge_method: "S256",
		code_challenge: challenge,
	})) url.searchParams.set(key, value);
	const result = await WebBrowser.openAuthSessionAsync(url.toString(), OIDC_REDIRECT_URI);
	if (result.type !== "success") return false;
	const callback = new URL(result.url);
	if (`${callback.protocol}//${callback.host}${callback.pathname}` !== OIDC_REDIRECT_URI || callback.searchParams.get("state") !== state) {
		throw new AoError("OIDC_STATE_MISMATCH", "The sign-in response could not be verified.");
	}
	if (callback.searchParams.has("error")) throw new AoError("OIDC_SIGN_IN_REFUSED", callback.searchParams.get("error_description") ?? "Sign-in was not completed.");
	const code = callback.searchParams.get("code");
	if (!code) throw new AoError("OIDC_NO_CODE", "Sign-in did not return a code.");
	const tokens = await tokenRequest(endpoints.token, {
		grant_type: "authorization_code",
		code,
		redirect_uri: OIDC_REDIRECT_URI,
		client_id: auth.clientId,
		code_verifier: verifier,
	});
	if (!tokens.refreshToken) throw new AoError("OIDC_NO_REFRESH_TOKEN", "The sign-in provider issued no refresh token.");
	await saveCredential(hostId, { issuer: auth.issuer, clientId: auth.clientId, refreshToken: tokens.refreshToken });
	setAccessToken(hostId, tokens.accessToken, tokens.expiresAt);
	void initOidc();
	return true;
}
