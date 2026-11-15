import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addRemote, applyRemoteChanges, readRemotes, updateRemote, type RemoteEntry } from "../main/remotes-store";

// NNTin fork: a saved host keeps its Authentik sign-in in remotes.json
// (main/remotes-store.ts).

const ISSUER = "https://auth.example/application/o/ao-remote/";
const signedIn: RemoteEntry = {
	label: "NUC", url: "https://ao.example", password: "", hostId: "h_nuc", accountUserId: "local",
	oidc: { issuer: ISSUER, clientId: "ao-remote", refreshToken: "refresh-1" },
};
const passwordHost: RemoteEntry = { label: "Box", url: "http://box:3011", password: "pw", hostId: "h_box", accountUserId: "local" };

describe("applyRemoteChanges", () => {
	it("keeps the sign-in through an edit that does not mention it", () => {
		expect(applyRemoteChanges(signedIn, { label: "Home" })).toEqual({ ...signedIn, label: "Home" });
		// Electron's structured clone keeps a key whose value is undefined.
		expect(applyRemoteChanges(signedIn, { label: "Home", oidc: undefined }).oidc).toEqual(signedIn.oidc);
	});

	it("replaces the sign-in when the refresh token rotates", () => {
		const rotated = { ...signedIn.oidc!, refreshToken: "refresh-2" };
		expect(applyRemoteChanges(signedIn, { oidc: rotated }).oidc).toEqual(rotated);
	});

	it("writes no oidc key for a password host", () => {
		expect(Object.keys(applyRemoteChanges(passwordHost, { label: "Box 2" }))).not.toContain("oidc");
	});
});

describe("remotes.json", () => {
	it("keeps the sign-in across writes and stays private to the user", async () => {
		const file = join(await mkdtemp(join(tmpdir(), "ao-nntin-store-")), "remotes.json");
		await addRemote(file, signedIn);
		await addRemote(file, passwordHost);
		expect(await readRemotes(file)).toEqual([signedIn, passwordHost]);

		await updateRemote(file, signedIn.url, { oidc: { ...signedIn.oidc!, refreshToken: "refresh-2" } });
		const [saved, other] = await readRemotes(file);
		expect(saved).toEqual({ ...signedIn, oidc: { ...signedIn.oidc!, refreshToken: "refresh-2" } });
		expect(other).toEqual(passwordHost);

		// The file holds refresh tokens. Node reports no POSIX mode on Windows.
		if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
	});
});
