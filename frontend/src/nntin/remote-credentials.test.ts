import { afterAll, afterEach, expect, it, vi } from "vitest";

// NNTin fork: which credential a saved host sends (main/remote-credentials.ts).
const provider = await vi.hoisted(async () => (await import("./support/fake-provider")).installFakeProvider());

import { bearerFor, configureRemoteTokens, currentBearer, remoteTokens } from "../main/remote-credentials";
import type { RemoteEntry } from "../main/remotes-store";
import { CLIENT_ID, ISSUER } from "./support/fake-provider";

const passwordHost: RemoteEntry = { label: "Box", url: "http://box:3011", password: "pw" };

let hosts = 0;
/** A signed-in host. Each test gets its own address: the token manager is shared. */
function signedInHost(password = ""): RemoteEntry {
	hosts += 1;
	return { label: "NUC", url: `https://ao-${hosts}.example`, password, oidc: { issuer: ISSUER, clientId: CLIENT_ID, refreshToken: "refresh-1" } };
}

afterEach(() => {
	provider.reset();
	configureRemoteTokens(async () => undefined);
});
afterAll(() => provider.uninstall());

it("sends the connection password for a password host", async () => {
	expect(currentBearer(passwordHost)).toBe("pw");
	await expect(bearerFor(passwordHost)).resolves.toBe("pw");
	expect(provider.forms).toEqual([]);
});

it("sends the access token for a signed-in host and never a leftover password", async () => {
	const host = signedInHost("leftover");
	remoteTokens.remember(host.url, { accessToken: "access-1", expiresAt: Date.now() + 600_000 });
	expect(currentBearer(host)).toBe("access-1");
	await expect(bearerFor(host)).resolves.toBe("access-1");
	// A token with time left is not renewed.
	expect(provider.forms).toEqual([]);
});

it("sends nothing rather than an expired access token", () => {
	const host = signedInHost("leftover");
	remoteTokens.remember(host.url, { accessToken: "access-1", expiresAt: Date.now() - 1 });
	// The daemon counts an invalid token toward its lockout, but not a missing one.
	expect(currentBearer(host)).toBe("");
});

it("renews a token close to expiry and hands the rotated refresh token to the saver", async () => {
	const host = signedInHost();
	const save = vi.fn(async () => undefined);
	configureRemoteTokens(save);
	provider.grantRefresh("refresh-1", { access_token: "access-2", refresh_token: "refresh-2", expires_in: 600 });
	remoteTokens.remember(host.url, { accessToken: "access-1", expiresAt: Date.now() + 30_000 });

	await expect(bearerFor(host)).resolves.toBe("access-2");

	expect(provider.forms).toHaveLength(1);
	expect(provider.forms[0]!.get("grant_type")).toBe("refresh_token");
	expect(provider.forms[0]!.get("client_id")).toBe(CLIENT_ID);
	expect(save).toHaveBeenCalledWith(host.url, { issuer: ISSUER, clientId: CLIENT_ID, refreshToken: "refresh-2" });
	expect(currentBearer(host)).toBe("access-2");
});

it("fails instead of falling back to the password when the sign-in cannot be renewed", async () => {
	const host = signedInHost("leftover");
	await expect(bearerFor(host)).rejects.toThrow("token request failed: invalid_grant");
	expect(currentBearer(host)).toBe("");
});
