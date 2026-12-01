import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// NNTin fork: the desktop encrypts saved Authentik refresh tokens with the OS
// keychain through Electron's safeStorage (main/remote-oidc-keychain.ts).

const electron = vi.hoisted(() => {
	const state = { available: true, backend: "gnome_libsecret", ready: () => undefined as void, whenReady: Promise.resolve() };
	return {
		state,
		module: {
			app: { whenReady: () => state.whenReady },
			safeStorage: {
				isEncryptionAvailable: () => state.available,
				getSelectedStorageBackend: () => state.backend,
				encryptString: (text: string) => Buffer.from(`keychain:${text}`),
				decryptString: (sealed: Buffer) => {
					const text = sealed.toString();
					if (!text.startsWith("keychain:")) throw new Error("not encrypted by this keychain");
					return text.slice("keychain:".length);
				},
			},
		},
	};
});
vi.mock("electron", () => electron.module);

import { protectRefreshTokens, sealSavedRefreshTokens } from "../main/remote-oidc-keychain";
import { setRefreshTokenCipher } from "../main/remote-oidc-seal";
import { addRemote, readRemotes } from "../main/remotes-store";

const ISSUER = "https://auth.example/application/o/ao-remote/";
const signedIn = {
	label: "NUC", url: "https://ao.example", password: "", hostId: "h_nuc", accountUserId: "local",
	oidc: { issuer: ISSUER, clientId: "ao-remote", refreshToken: "refresh-1" },
};
const passwordHost = { label: "Box", url: "http://box:3011", password: "pw", hostId: "h_box", accountUserId: "local" };
const sealed = Buffer.from("keychain:refresh-1").toString("base64");

/** remotes.json as a build without encryption left it. */
async function plaintextFile(): Promise<string> {
	const file = join(await mkdtemp(join(tmpdir(), "ao-nntin-keychain-")), "remotes.json");
	await writeFile(file, JSON.stringify({ remotes: [signedIn, passwordHost] }), "utf8");
	await chmod(file, 0o600);
	return file;
}

const onDisk = async (file: string) => (JSON.parse(await readFile(file, "utf8")) as { remotes: unknown[] }).remotes;
const platform = process.platform;
const runOn = (name: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: name });

beforeEach(() => {
	electron.state.available = true;
	electron.state.backend = "gnome_libsecret";
	electron.state.whenReady = new Promise<void>((resolve) => { electron.state.ready = resolve; });
});

afterEach(() => {
	runOn(platform);
	setRefreshTokenCipher(() => null);
	vi.restoreAllMocks();
});

it("encrypts the refresh tokens already saved, once the app is ready", async () => {
	const file = await plaintextFile();
	protectRefreshTokens(file);

	// safeStorage is not usable before Electron is ready.
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(await readFile(file, "utf8")).toContain("refresh-1");

	electron.state.ready();
	await vi.waitFor(async () => expect(await readFile(file, "utf8")).not.toContain("refresh-1"));
	expect(await onDisk(file)).toEqual([
		{ ...signedIn, oidc: { issuer: ISSUER, clientId: "ao-remote", sealedRefreshToken: sealed } },
		passwordHost,
	]);
	expect(await readRemotes(file)).toEqual([signedIn, passwordHost]);
});

it("encrypts a sign-in saved after start-up", async () => {
	const file = join(await mkdtemp(join(tmpdir(), "ao-nntin-keychain-")), "remotes.json");
	protectRefreshTokens(file);
	electron.state.ready();

	await addRemote(file, signedIn);

	expect(await readFile(file, "utf8")).not.toContain("refresh-1");
	expect(await readRemotes(file)).toEqual([signedIn]);
});

it("does not rewrite a file that is already encrypted", async () => {
	const file = await plaintextFile();
	protectRefreshTokens(file);
	electron.state.ready();
	await vi.waitFor(async () => expect(await readFile(file, "utf8")).not.toContain("refresh-1"));
	const before = await readFile(file, "utf8");

	await sealSavedRefreshTokens(file);

	expect(await readFile(file, "utf8")).toBe(before);
});

it.each([
	["Electron reports no encryption", () => { electron.state.available = false; }],
	["Linux has no secret service, only safeStorage's fixed key", () => { runOn("linux"); electron.state.backend = "basic_text"; }],
	["Linux cannot tell which backend it uses", () => { runOn("linux"); electron.state.backend = "unknown"; }],
])("keeps plaintext when %s", async (_name, arrange) => {
	arrange();
	const file = await plaintextFile();
	protectRefreshTokens(file);
	electron.state.ready();
	await sealSavedRefreshTokens(file);

	expect(await onDisk(file)).toEqual([signedIn, passwordHost]);
	expect(await readRemotes(file)).toEqual([signedIn, passwordHost]);
});

it("uses Windows data protection without asking for a backend", async () => {
	runOn("win32");
	electron.state.backend = "unknown";
	const file = await plaintextFile();
	protectRefreshTokens(file);
	electron.state.ready();
	await vi.waitFor(async () => expect(await readFile(file, "utf8")).not.toContain("refresh-1"));
});

it("does nothing when there is no remotes.json yet", async () => {
	const file = join(await mkdtemp(join(tmpdir(), "ao-nntin-keychain-")), "remotes.json");
	await expect(sealSavedRefreshTokens(file)).resolves.toBeUndefined();
	await expect(readFile(file, "utf8")).rejects.toThrow();
});
