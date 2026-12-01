import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// NNTin fork: adding, editing and removing a remote host that signs in with
// Authentik (main/remotes-main.ts), from the IPC call down to remotes.json.
// The provider, the host and the browser are stand-ins; the app code is real.
const provider = await vi.hoisted(async () => (await import("./support/fake-provider")).installFakeProvider());

import { configureRemoteTokens, remoteTokens } from "../main/remote-credentials";
import { RemoteRegistry } from "../main/remote-registry";
import { registerRemotesIpc, type RemotesIpcDeps } from "../main/remotes-main";
import { updateRemote, type RemoteEntry } from "../main/remotes-store";
import { LOCAL_REMOTE_ACCOUNT } from "../shared/remote-account";
import { CLIENT_ID, ISSUER } from "./support/fake-provider";

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

// ipcMain stand-in: records what was registered and lets a test invoke it.
function fakeIpc() {
	const handlers = new Map<string, Handler>();
	return {
		ipcMain: { handle: (channel: string, handler: Handler) => void handlers.set(channel, handler) },
		invoke: (channel: string, ...args: unknown[]) => {
			const handler = handlers.get(channel);
			if (!handler) throw new Error(`no handler for ${channel}`);
			return handler({}, ...args);
		},
	};
}

/** Registers the handlers the way main.ts does in the fork: no AO Cloud account. */
function register(ipc: ReturnType<typeof fakeIpc>, deps: Pick<RemotesIpcDeps, "file"> & Partial<RemotesIpcDeps>): void {
	registerRemotesIpc(ipc.ipcMain, {
		registry: new RemoteRegistry(async () => { throw new Error("unused"); }),
		requireAccount: async () => undefined,
		getAccountId: async () => LOCAL_REMOTE_ACCOUNT,
		localIdentity: async () => "h_this_pc",
		// Without an AO Cloud session nothing may reach AO Cloud.
		cloudRequest: async () => { throw new Error("unexpected AO Cloud request"); },
		...deps,
	});
}

async function remotesFile(entries: RemoteEntry[] = []): Promise<string> {
	const path = join(await mkdtemp(join(tmpdir(), "ao-nntin-remotes-")), "remotes.json");
	await writeFile(path, JSON.stringify({ remotes: entries }), "utf8");
	await chmod(path, 0o600);
	return path;
}

async function savedEntries(file: string): Promise<RemoteEntry[]> {
	return (JSON.parse(await readFile(file, "utf8")) as { remotes: RemoteEntry[] }).remotes;
}

const closers: Array<() => Promise<void>> = [];

/** A daemon's remote listener: the public identity probe, and routes that accept the listed Bearer values. */
async function fakeHost({ advertise, accept }: { advertise: boolean; accept: string[] }) {
	const seen: Array<string | undefined> = [];
	// Every request but the identity probe, with its Bearer value.
	const requests: string[] = [];
	const server = createServer((request, response) => {
		response.setHeader("content-type", "application/json");
		if (request.url === "/api/v1/identity") {
			response.end(JSON.stringify({ hostId: "h_nuc", apiVersion: 1, ...(advertise ? { auth: { type: "oidc", issuer: ISSUER, clientId: CLIENT_ID } } : {}) }));
			return;
		}
		seen.push(request.headers.authorization);
		requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
		if (!accept.some((bearer) => request.headers.authorization === `Bearer ${bearer}`)) {
			response.statusCode = 401;
			response.end("{}");
			return;
		}
		response.end(JSON.stringify({ status: "ok", service: "agent-orchestrator-daemon", pid: 1 }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("missing test port");
	return { url: `http://127.0.0.1:${address.port}`, seen, requests };
}

const signedInEntry = (url: string, refreshToken: string): RemoteEntry => ({
	label: "NUC", url, password: "", hostId: "h_nuc", accountUserId: LOCAL_REMOTE_ACCOUNT,
	oidc: { issuer: ISSUER, clientId: CLIENT_ID, refreshToken },
});

afterEach(async () => {
	provider.reset();
	configureRemoteTokens(async () => undefined);
	await Promise.all(closers.splice(0).map((close) => close()));
});
afterAll(() => provider.uninstall());

describe("adding a host", () => {
	it("signs in through the browser when the password is blank and saves only the refresh token", async () => {
		const host = await fakeHost({ advertise: true, accept: ["access-1"] });
		provider.grantCode({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 600 });
		const file = await remotesFile();
		const ipc = fakeIpc();
		const openExternal = vi.fn(provider.browser);
		register(ipc, { file, openExternal });

		await expect(ipc.invoke("remotes:add", { label: "NUC", url: host.url, password: "" })).resolves.toBe("online");

		expect(openExternal).toHaveBeenCalledTimes(1);
		const authorize = new URL(openExternal.mock.calls[0]![0]);
		expect(`${authorize.origin}${authorize.pathname}`).toBe("https://auth.example/authorize/");
		expect(authorize.searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(provider.forms.map((form) => form.get("grant_type"))).toEqual(["authorization_code"]);
		// The host was asked once, with the access token.
		expect(host.seen).toEqual(["Bearer access-1"]);
		expect(await savedEntries(file)).toEqual([signedInEntry(host.url, "refresh-1")]);
		// The access token stays in memory.
		expect(await readFile(file, "utf8")).not.toContain("access-1");
		// Without an AO Cloud session the host belongs to the local account and is listed.
		await expect(ipc.invoke("remotes:list")).resolves.toEqual([expect.objectContaining({ hostId: "h_nuc", label: "NUC", url: host.url })]);
	});

	it("refuses a blank password when the host does not advertise a sign-in", async () => {
		const host = await fakeHost({ advertise: false, accept: [] });
		const file = await remotesFile();
		const ipc = fakeIpc();
		const openExternal = vi.fn(provider.browser);
		register(ipc, { file, openExternal });

		await expect(ipc.invoke("remotes:add", { label: "NUC", url: host.url, password: "" })).resolves.toBe("unauthorized");

		expect(openExternal).not.toHaveBeenCalled();
		expect(host.seen).toEqual([]);
		expect(await savedEntries(file)).toEqual([]);
	});

	it("still pairs a password host with its password", async () => {
		const host = await fakeHost({ advertise: false, accept: ["secret"] });
		const file = await remotesFile();
		const ipc = fakeIpc();
		const openExternal = vi.fn(provider.browser);
		register(ipc, { file, openExternal });

		await expect(ipc.invoke("remotes:add", { label: "Box", url: host.url, password: "secret" })).resolves.toBe("online");

		expect(openExternal).not.toHaveBeenCalled();
		// Upstream first offers the password for a device token (v0.15.0); this host
		// predates device tokens, so the password is kept and checked. Nothing else sees it.
		expect(host.requests).toEqual([
			"POST /api/v1/remote-host/devices Bearer secret",
			"GET /healthz Bearer secret",
		]);
		expect(await savedEntries(file)).toEqual([{ label: "Box", url: host.url, password: "secret", hostId: "h_nuc", accountUserId: LOCAL_REMOTE_ACCOUNT }]);
	});

	it("does not save a host when the sign-in is not completed", async () => {
		const host = await fakeHost({ advertise: true, accept: [] });
		const file = await remotesFile();
		const ipc = fakeIpc();
		// The provider refuses the code: no grant was prepared.
		register(ipc, { file, openExternal: provider.browser });

		await expect(ipc.invoke("remotes:add", { label: "NUC", url: host.url, password: "" })).rejects.toThrow("token request failed");

		expect(host.seen).toEqual([]);
		expect(await savedEntries(file)).toEqual([]);
	});
});

describe("editing a signed-in host", () => {
	it("keeps the sign-in and does not open the browser while the token can be renewed", async () => {
		const host = await fakeHost({ advertise: true, accept: ["access-9"] });
		provider.grantRefresh("refresh-1", { access_token: "access-9", refresh_token: "refresh-2", expires_in: 600 });
		const file = await remotesFile([signedInEntry(host.url, "refresh-1")]);
		// main.ts saves a rotated refresh token like this.
		configureRemoteTokens(async (url, oidc) => { await updateRemote(file, url, { oidc }); });
		const ipc = fakeIpc();
		const openExternal = vi.fn(provider.browser);
		register(ipc, { file, openExternal });

		await expect(ipc.invoke("remotes:update", host.url, { label: "Home" })).resolves.toBe("online");

		expect(openExternal).not.toHaveBeenCalled();
		expect(host.seen).toEqual(["Bearer access-9"]);
		// The rename and the rotated refresh token both land in the file.
		expect(await savedEntries(file)).toEqual([{ ...signedInEntry(host.url, "refresh-2"), label: "Home" }]);
	});

	it("signs in again on save when the saved sign-in can no longer be renewed", async () => {
		const host = await fakeHost({ advertise: true, accept: ["access-2"] });
		// The saved refresh token expired: the provider refuses it.
		provider.grantCode({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 600 });
		const file = await remotesFile([signedInEntry(host.url, "stale-refresh")]);
		const ipc = fakeIpc();
		const openExternal = vi.fn(provider.browser);
		register(ipc, { file, openExternal });

		await expect(ipc.invoke("remotes:update", host.url, { label: "NUC" })).resolves.toBe("online");

		expect(openExternal).toHaveBeenCalledTimes(1);
		expect(provider.forms.map((form) => form.get("grant_type"))).toEqual(["refresh_token", "authorization_code"]);
		expect(host.seen).toEqual(["Bearer access-2"]);
		expect(await savedEntries(file)).toEqual([signedInEntry(host.url, "refresh-2")]);
	});
});

describe("removing a signed-in host", () => {
	it("forgets its access token and its refresh token", async () => {
		const host = await fakeHost({ advertise: true, accept: ["access-1"] });
		provider.grantCode({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 600 });
		const file = await remotesFile();
		const ipc = fakeIpc();
		register(ipc, { file, openExternal: provider.browser });
		await expect(ipc.invoke("remotes:add", { label: "NUC", url: host.url, password: "" })).resolves.toBe("online");
		expect(remoteTokens.current(host.url)).toBe("access-1");

		await ipc.invoke("remotes:remove", host.url);

		expect(remoteTokens.current(host.url)).toBe("");
		expect(await savedEntries(file)).toEqual([]);
	});
});
