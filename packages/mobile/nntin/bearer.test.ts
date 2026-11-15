import { afterEach, describe, expect, it } from "vitest";
import { bearerHeader } from "../lib/bearer";
import { parseIdentityAuth } from "../lib/oidcIdentity";
import { currentAccessToken, hasOidc, markSignedIn, setAccessToken } from "../lib/oidcState";

// NNTin fork: which credential the phone sends to a machine (lib/bearer.ts,
// lib/oidcState.ts), and how it reads the machine's sign-in method
// (lib/oidcIdentity.ts).

afterEach(() => markSignedIn("h_nuc", false));

describe("bearerHeader", () => {
	it("sends the connection password for password machines", () => {
		expect(bearerHeader({ password: "pw", hostId: "h_pw" })).toEqual({ Authorization: "Bearer pw" });
		expect(bearerHeader({ password: "pw" })).toEqual({ Authorization: "Bearer pw" });
		expect(bearerHeader({ password: "" })).toEqual({});
	});

	it("sends the access token for a signed-in machine and never the password", () => {
		markSignedIn("h_nuc", true);
		setAccessToken("h_nuc", "at1", Date.now() + 60_000);
		expect(bearerHeader({ password: "stale", hostId: "h_nuc" })).toEqual({ Authorization: "Bearer at1" });
		// Expired: no header at all, so the daemon's lockout doesn't count it.
		setAccessToken("h_nuc", "at1", Date.now() - 1);
		expect(bearerHeader({ password: "stale", hostId: "h_nuc" })).toEqual({});
		markSignedIn("h_nuc", false);
		expect(bearerHeader({ password: "stale", hostId: "h_nuc" })).toEqual({ Authorization: "Bearer stale" });
	});

	it("keeps one machine's sign-in apart from another's", () => {
		markSignedIn("h_nuc", true);
		setAccessToken("h_nuc", "at1", Date.now() + 60_000);
		expect(bearerHeader({ password: "pw", hostId: "h_other" })).toEqual({ Authorization: "Bearer pw" });
	});
});

describe("sign-in state", () => {
	it("forgets the access token when a machine signs out", () => {
		markSignedIn("h_nuc", true);
		setAccessToken("h_nuc", "at1", Date.now() + 60_000);
		expect(hasOidc("h_nuc")).toBe(true);
		expect(currentAccessToken("h_nuc")).toBe("at1");
		markSignedIn("h_nuc", false);
		expect(hasOidc("h_nuc")).toBe(false);
		expect(currentAccessToken("h_nuc")).toBe("");
		expect(hasOidc(undefined)).toBe(false);
		expect(currentAccessToken(undefined)).toBe("");
	});
});

describe("parseIdentityAuth", () => {
	it("reads the advertised sign-in and rejects unsafe values", () => {
		const issuer = "https://auth.example/application/o/ao-remote/";
		expect(parseIdentityAuth({ hostId: "h", auth: { type: "oidc", issuer, clientId: "ao-remote" } })).toEqual({ type: "oidc", issuer, clientId: "ao-remote" });
		expect(parseIdentityAuth({ hostId: "h" })).toBeNull();
		expect(parseIdentityAuth({ auth: { type: "oidc", issuer: "http://plain/", clientId: "x" } })).toBeNull();
		expect(parseIdentityAuth({ auth: { type: "oidc", issuer, clientId: "" } })).toBeNull();
		expect(parseIdentityAuth({ auth: { type: "saml", issuer, clientId: "x" } })).toBeNull();
		expect(parseIdentityAuth(null)).toBeNull();
	});
});
