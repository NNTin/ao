import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteTokenManager } from "../main/remote-oidc";
import { setRefreshTokenCipher, type RefreshTokenCipher } from "../main/remote-oidc-seal";
import { addRemote, readRemotes, updateRemote, type RemoteEntry } from "../main/remotes-store";

// NNTin fork: the Authentik refresh token is encrypted in remotes.json and
// decrypted only in memory (main/remote-oidc-seal.ts, main/remotes-store.ts).

const ISSUER = "https://auth.example/application/o/ao-remote/";
const signedIn: RemoteEntry = {
	label: "NUC", url: "https://ao.example", password: "", hostId: "h_nuc", accountUserId: "local",
	oidc: { issuer: ISSUER, clientId: "ao-remote", refreshToken: "refresh-1" },
};
const passwordHost: RemoteEntry = { label: "Box", url: "http://box:3011", password: "pw", hostId: "h_box", accountUserId: "local" };

/** A stand-in for one OS keychain: it can only read what it wrote itself. */
function keychain(name: string): RefreshTokenCipher {
	const prefix = `${name}:`;
	return {
		encrypt: (plain) => prefix + Buffer.from(plain).toString("base64"),
		decrypt: (sealed) => {
			if (!sealed.startsWith(prefix)) throw new Error("encrypted by another keychain");
			return Buffer.from(sealed.slice(prefix.length), "base64").toString();
		},
	};
}

const use = (cipher: RefreshTokenCipher | null) => setRefreshTokenCipher(() => cipher);
const newFile = async () => join(await mkdtemp(join(tmpdir(), "ao-nntin-seal-")), "remotes.json");
const onDisk = async (file: string) => (JSON.parse(await readFile(file, "utf8")) as { remotes: Array<Record<string, unknown>> }).remotes;

afterEach(() => use(null));

describe("with a keychain", () => {
	it("writes the refresh token encrypted and reads it back", async () => {
		use(keychain("windows"));
		const file = await newFile();
		await addRemote(file, signedIn);

		expect(await readFile(file, "utf8")).not.toContain("refresh-1");
		expect((await onDisk(file))[0]).toEqual({ ...signedIn, oidc: { issuer: ISSUER, clientId: "ao-remote", sealedRefreshToken: keychain("windows").encrypt("refresh-1") } });
		expect(await readRemotes(file)).toEqual([signedIn]);
	});

	it("encrypts a rotated refresh token too", async () => {
		use(keychain("windows"));
		const file = await newFile();
		await addRemote(file, signedIn);
		await updateRemote(file, signedIn.url, { oidc: { ...signedIn.oidc!, refreshToken: "refresh-2" } });

		const text = await readFile(file, "utf8");
		expect(text).not.toContain("refresh-1");
		expect(text).not.toContain("refresh-2");
		expect((await readRemotes(file))[0]!.oidc!.refreshToken).toBe("refresh-2");
	});

	it("reads a token saved before encryption existed and encrypts it on the next write", async () => {
		const file = await newFile();
		await addRemote(file, signedIn);
		expect(await readFile(file, "utf8")).toContain("refresh-1");

		use(keychain("windows"));
		expect(await readRemotes(file)).toEqual([signedIn]);
		await updateRemote(file, signedIn.url, { label: "Home" });
		expect(await readFile(file, "utf8")).not.toContain("refresh-1");
		expect(await readRemotes(file)).toEqual([{ ...signedIn, label: "Home" }]);
	});

	it("leaves a password host as it was", async () => {
		use(keychain("windows"));
		const file = await newFile();
		await addRemote(file, passwordHost);
		expect(await onDisk(file)).toEqual([passwordHost]);
		expect(await readRemotes(file)).toEqual([passwordHost]);
	});
});

describe("without a keychain", () => {
	it("keeps the refresh token in plaintext", async () => {
		const file = await newFile();
		await addRemote(file, signedIn);
		expect(await onDisk(file)).toEqual([signedIn]);
		expect(await readRemotes(file)).toEqual([signedIn]);
	});
});

describe("a token another keychain encrypted", () => {
	// remotes.json copied to another computer or user account, or a keychain that was reset.
	async function fromAnotherKeychain(): Promise<{ file: string; blob: string }> {
		use(keychain("old-pc"));
		const file = await newFile();
		await addRemote(file, signedIn);
		use(keychain("new-pc"));
		return { file, blob: keychain("old-pc").encrypt("refresh-1") };
	}

	it("is reported as a sign-in that has to be repeated", async () => {
		const { file, blob } = await fromAnotherKeychain();
		expect((await readRemotes(file))[0]!.oidc).toEqual({ issuer: ISSUER, clientId: "ao-remote", refreshToken: "", sealedRefreshToken: blob });
	});

	it("is kept through an edit, so the original keychain can still read it", async () => {
		const { file, blob } = await fromAnotherKeychain();
		await updateRemote(file, signedIn.url, { label: "Home" });
		expect((await onDisk(file))[0]!.oidc).toEqual({ issuer: ISSUER, clientId: "ao-remote", sealedRefreshToken: blob });

		use(keychain("old-pc"));
		expect(await readRemotes(file)).toEqual([{ ...signedIn, label: "Home" }]);
	});

	it("is the same without any keychain", async () => {
		const { file, blob } = await fromAnotherKeychain();
		use(null);
		expect((await readRemotes(file))[0]!.oidc).toMatchObject({ refreshToken: "", sealedRefreshToken: blob });
		await updateRemote(file, signedIn.url, { label: "Home" });
		expect((await onDisk(file))[0]!.oidc).toEqual({ issuer: ISSUER, clientId: "ao-remote", sealedRefreshToken: blob });
	});

	it("is replaced when the user signs in again", async () => {
		const { file, blob } = await fromAnotherKeychain();
		await updateRemote(file, signedIn.url, { oidc: { issuer: ISSUER, clientId: "ao-remote", refreshToken: "refresh-9" } });

		const text = await readFile(file, "utf8");
		expect(text).not.toContain(blob);
		expect(text).not.toContain("refresh-9");
		expect((await readRemotes(file))[0]!.oidc).toEqual({ issuer: ISSUER, clientId: "ao-remote", refreshToken: "refresh-9" });
	});

	it("is never sent to the provider as an empty refresh token", async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		const manager = new RemoteTokenManager(async () => undefined, fetchImpl);
		await expect(manager.ensure(signedIn.url, { issuer: ISSUER, clientId: "ao-remote", refreshToken: "", sealedRefreshToken: "old-pc:abc" }))
			.rejects.toThrow("sign in again");
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
