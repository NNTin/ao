import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteTokens } from "../main/remote-credentials";
import { startRemoteProxy, type ActiveProxy } from "../main/remote-proxy";
import type { RemoteEntry } from "../main/remotes-store";

// NNTin fork: the main-process proxy adds the host's credential to every
// request the renderer makes (main/remote-proxy.ts). For a signed-in host that
// is the current access token.

let upstream: Server | undefined;
let proxy: ActiveProxy | undefined;

beforeEach(() => {
	// The proxy narrates its lifecycle; keep the test output readable.
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await proxy?.close();
	upstream?.closeAllConnections();
	await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
	upstream = undefined;
	proxy = undefined;
});

/** A remote host that records the Authorization header of every request. */
async function startUpstream(): Promise<{ url: string; seen: Array<string | undefined> }> {
	const seen: Array<string | undefined> = [];
	upstream = createServer((request, response) => {
		seen.push(request.headers.authorization);
		response.writeHead(200, { "content-type": "application/json" });
		response.end("{}");
	});
	await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, seen };
}

it("sends a signed-in host's current access token, and a renewed one once it exists", async () => {
	const { url, seen } = await startUpstream();
	const entry: RemoteEntry = {
		label: "NUC", url, password: "leftover",
		oidc: { issuer: "https://auth.example/application/o/ao-remote/", clientId: "ao-remote", refreshToken: "refresh-1" },
	};
	remoteTokens.remember(url, { accessToken: "access-1", expiresAt: Date.now() + 600_000 });
	proxy = await startRemoteProxy(entry);

	expect((await fetch(`${proxy.base}/api/v1/projects`)).status).toBe(200);
	// The token manager renews in the background while the host stays connected.
	remoteTokens.remember(url, { accessToken: "access-2", expiresAt: Date.now() + 600_000 });
	expect((await fetch(`${proxy.base}/api/v1/projects`)).status).toBe(200);

	expect(seen).toEqual(["Bearer access-1", "Bearer access-2"]);
	remoteTokens.forget(url);
});

it("keeps sending a password host's password", async () => {
	const { url, seen } = await startUpstream();
	proxy = await startRemoteProxy({ label: "Box", url, password: "pw" });

	expect((await fetch(`${proxy.base}/api/v1/projects`)).status).toBe(200);

	expect(seen).toEqual(["Bearer pw"]);
});
