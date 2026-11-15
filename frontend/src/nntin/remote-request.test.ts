import { describe, expect, it, vi } from "vitest";
import { probeRemote, readRemoteIdentity, readRemoteIdentityDetails } from "../main/remote-request";

// NNTin fork: the identity probe carries the host's sign-in method, and the
// health probe sends the credential it is given (main/remote-request.ts).

const ISSUER = "https://auth.example/application/o/ao-remote/";

function answering(body: unknown) {
	return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }));
}

describe("identity probe", () => {
	it("reads the advertised sign-in together with the host id", async () => {
		const fetchImpl = answering({ hostId: "h_nuc", apiVersion: 1, auth: { type: "oidc", issuer: ISSUER, clientId: "ao-remote" } });
		await expect(readRemoteIdentityDetails({ url: "https://ao.example" }, fetchImpl)).resolves.toEqual({
			hostId: "h_nuc",
			auth: { type: "oidc", issuer: ISSUER, clientId: "ao-remote" },
		});
		expect(fetchImpl.mock.calls[0]![0]).toBe("https://ao.example/api/v1/identity");
		// The probe runs before any sign-in, so it carries no credential.
		expect(new Headers(fetchImpl.mock.calls[0]![1]?.headers).has("authorization")).toBe(false);
	});

	it("reports no sign-in for a password host", async () => {
		const fetchImpl = answering({ hostId: "h_box", apiVersion: 1 });
		await expect(readRemoteIdentityDetails({ url: "http://box:3011" }, fetchImpl)).resolves.toEqual({ hostId: "h_box", auth: null });
		await expect(readRemoteIdentity({ url: "http://box:3011" }, fetchImpl)).resolves.toBe("h_box");
	});

	it("ignores a sign-in whose provider is not https", async () => {
		const fetchImpl = answering({ hostId: "h_nuc", apiVersion: 1, auth: { type: "oidc", issuer: "http://auth.example/", clientId: "ao-remote" } });
		await expect(readRemoteIdentityDetails({ url: "https://ao.example" }, fetchImpl)).resolves.toEqual({ hostId: "h_nuc", auth: null });
	});
});

describe("health probe", () => {
	const healthy = () => answering({ status: "ok", service: "agent-orchestrator-daemon", pid: 1 });
	const sent = (fetchImpl: ReturnType<typeof healthy>) => new Headers(fetchImpl.mock.calls[0]![1]?.headers).get("authorization");

	it("sends the access token it is given, not the saved password", async () => {
		const fetchImpl = healthy();
		await expect(probeRemote({ label: "NUC", url: "https://ao.example", password: "leftover", hostId: "h_nuc" }, fetchImpl, 5_000, "access-1")).resolves.toBe("online");
		expect(sent(fetchImpl)).toBe("Bearer access-1");
	});

	it("sends a password host's password", async () => {
		const fetchImpl = healthy();
		await expect(probeRemote({ label: "Box", url: "http://box:3011", password: "pw", hostId: "h_box" }, fetchImpl)).resolves.toBe("online");
		expect(sent(fetchImpl)).toBe("Bearer pw");
	});
});
