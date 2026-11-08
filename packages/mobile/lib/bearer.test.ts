import { describe, expect, it } from "vitest";
import { bearerHeader } from "./bearer";
import { parseIdentityAuth } from "./oidcIdentity";
import { markSignedIn, setAccessToken } from "./oidcState";

// NNTin fork: machines that sign in with Authentik.
describe("bearerHeader", () => {
	it("sends the connection password for password machines", () => {
		expect(bearerHeader({ password: "pw", hostId: "h_pw" })).toEqual({ Authorization: "Bearer pw" });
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
});

describe("parseIdentityAuth", () => {
	it("reads the advertised sign-in and rejects unsafe values", () => {
		const issuer = "https://auth.example/application/o/ao-remote/";
		expect(parseIdentityAuth({ hostId: "h", auth: { type: "oidc", issuer, clientId: "ao-remote" } })).toEqual({ type: "oidc", issuer, clientId: "ao-remote" });
		expect(parseIdentityAuth({ hostId: "h" })).toBeNull();
		expect(parseIdentityAuth({ auth: { type: "oidc", issuer: "http://plain/", clientId: "x" } })).toBeNull();
	});
});
