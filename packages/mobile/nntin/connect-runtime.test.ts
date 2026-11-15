import { afterEach, describe, expect, it, vi } from "vitest";

// NNTin fork: the phone reads a machine's sign-in method from the public
// identity probe, and its authenticated requests carry the access token
// (lib/connectRuntime.ts).

// Everything below the seam reaches into native storage.
vi.mock("../lib/config", () => ({}));
vi.mock("../lib/hosts", () => ({
	findHost: vi.fn(),
	updateHostEndpoints: vi.fn(),
	adoptHostIdentity: vi.fn(),
	touchHost: vi.fn(),
}));

import type { ServerConfig } from "../lib/config";
import { fetchAdvertisedEndpoints, probeIdentity, probeIdentityDetails } from "../lib/connectRuntime";
import { markSignedIn, setAccessToken } from "../lib/oidcState";

const ISSUER = "https://auth.example/application/o/ao-remote/";
const target = { host: "ao.example", httpPort: "443", secure: true };

function answering(body: unknown) {
	const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, json: async () => body }));
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

afterEach(() => {
	vi.unstubAllGlobals();
	markSignedIn("h_nuc", false);
});

describe("identity probe", () => {
	it("returns the machine's sign-in method with its id, without sending a credential", async () => {
		const fetchMock = answering({ hostId: "h_nuc", apiVersion: 1, auth: { type: "oidc", issuer: ISSUER, clientId: "ao-remote" } });
		await expect(probeIdentityDetails(target)).resolves.toEqual({
			hostId: "h_nuc",
			auth: { type: "oidc", issuer: ISSUER, clientId: "ao-remote" },
		});
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe("https://ao.example:443/api/v1/identity");
		expect(init?.headers).toBeUndefined();
	});

	it("reports no sign-in for a password machine", async () => {
		answering({ hostId: "h_box", apiVersion: 1 });
		await expect(probeIdentityDetails(target)).resolves.toEqual({ hostId: "h_box", auth: null });
		await expect(probeIdentity(target)).resolves.toBe("h_box");
	});
});

describe("endpoint refresh", () => {
	const config = { ...target, muxPort: "", password: "leftover", hostId: "h_nuc" } as ServerConfig;
	const sent = (fetchMock: ReturnType<typeof answering>) => fetchMock.mock.calls[0]![1]?.headers as Record<string, string>;

	it("sends a signed-in machine's access token", async () => {
		markSignedIn("h_nuc", true);
		setAccessToken("h_nuc", "at1", Date.now() + 60_000);
		const fetchMock = answering({ endpoints: [] });
		await expect(fetchAdvertisedEndpoints(config)).resolves.toEqual([]);
		expect(sent(fetchMock)).toEqual({ Authorization: "Bearer at1", "X-AO-Expected-Host-ID": "h_nuc" });
	});

	it("sends no credential, and never the password, while a signed-in machine has no valid token", async () => {
		markSignedIn("h_nuc", true);
		const fetchMock = answering({ endpoints: [] });
		await fetchAdvertisedEndpoints(config);
		expect(sent(fetchMock)).toEqual({ "X-AO-Expected-Host-ID": "h_nuc" });
	});

	it("sends a password machine's password", async () => {
		const fetchMock = answering({ endpoints: [] });
		await fetchAdvertisedEndpoints({ ...config, password: "pw" });
		expect(sent(fetchMock)).toEqual({ Authorization: "Bearer pw", "X-AO-Expected-Host-ID": "h_nuc" });
	});
});
