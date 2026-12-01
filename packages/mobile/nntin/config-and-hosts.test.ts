import { beforeEach, describe, expect, it, vi } from "vitest";

// NNTin fork: request headers carry the Authentik access token
// (lib/config.ts), saved sign-ins are loaded before the first request, and
// removing a machine deletes its sign-in (lib/hosts.ts).

const plain = vi.hoisted(() => new Map<string, string>());
const secure = vi.hoisted(() => new Map<string, string>());
const oidc = vi.hoisted(() => ({ initOidc: vi.fn(async () => undefined), forgetOidc: vi.fn(async () => undefined) }));
const storageReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: vi.fn(async (key: string) => {
			storageReads.count += 1;
			return plain.get(key) ?? null;
		}),
		setItem: vi.fn(async (key: string, value: string) => void plain.set(key, value)),
		removeItem: vi.fn(async (key: string) => void plain.delete(key)),
	},
}));
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(async (key: string) => secure.get(key) ?? null),
	setItemAsync: vi.fn(async (key: string, value: string) => void secure.set(key, value)),
	deleteItemAsync: vi.fn(async (key: string) => void secure.delete(key)),
}));
vi.mock("../lib/oidc", () => oidc);

import { authHeaders, DEFAULT_CONFIG, loadConfig } from "../lib/config";
import { loadHosts, removeHost, saveHost } from "../lib/hosts";
import { markSignedIn, setAccessToken } from "../lib/oidcState";

beforeEach(() => {
	plain.clear();
	secure.clear();
	storageReads.count = 0;
	oidc.initOidc.mockReset().mockResolvedValue(undefined);
	oidc.forgetOidc.mockReset().mockResolvedValue(undefined);
	markSignedIn("h_nuc", false);
});

describe("authHeaders", () => {
	const machine = { ...DEFAULT_CONFIG, host: "ao.example", password: "leftover", hostId: "h_nuc" };

	it("carries the access token for a signed-in machine", () => {
		markSignedIn("h_nuc", true);
		setAccessToken("h_nuc", "at1", Date.now() + 60_000);
		expect(authHeaders(machine)).toEqual({ Authorization: "Bearer at1", "X-AO-Expected-Host-ID": "h_nuc" });
	});

	it("carries no credential while a signed-in machine has no valid token", () => {
		markSignedIn("h_nuc", true);
		expect(authHeaders(machine)).toEqual({ "X-AO-Expected-Host-ID": "h_nuc" });
	});

	it("carries the password for a password machine", () => {
		expect(authHeaders({ ...machine, password: "pw" })).toEqual({ Authorization: "Bearer pw", "X-AO-Expected-Host-ID": "h_nuc" });
	});
});

describe("loadConfig", () => {
	it("loads saved sign-ins before it reads the saved machine", async () => {
		let signInsLoaded: () => void = () => undefined;
		oidc.initOidc.mockReturnValue(new Promise<undefined>((resolve) => { signInsLoaded = () => resolve(undefined); }));

		const loading = loadConfig();
		await Promise.resolve();
		expect(oidc.initOidc).toHaveBeenCalledTimes(1);
		expect(storageReads.count).toBe(0);

		signInsLoaded();
		await expect(loading).resolves.toMatchObject({ httpPort: "3011" });
		expect(storageReads.count).toBeGreaterThan(0);
	});
});

describe("removeHost", () => {
	const machine = (id: string) => ({ id, name: id, platform: "linux", endpoints: [], token: "", lastConnected: 1 });

	it("deletes the removed machine's sign-in and no other", async () => {
		await saveHost(machine("h_nuc"));
		await saveHost(machine("h_other"));

		await removeHost("h_nuc");

		expect(oidc.forgetOidc.mock.calls).toEqual([["h_nuc"]]);
		expect((await loadHosts()).map((host) => host.id)).toEqual(["h_other"]);
	});
});
