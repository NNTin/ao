import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// NNTin fork: hunks in files that cannot be imported into a test (main.ts
// starts the app) or have no narrow seam (the shell route, generated types).
// The behaviour behind them is tested elsewhere in this folder; these guards
// only catch a merge that drops the hunk.
//
// The guards read source. When one fails after an upstream merge, find where
// the code moved, restore the behaviour, then update the pattern here. Never
// loosen a pattern only to make it pass.

// Vitest runs from frontend/.
const src = join(process.cwd(), "src");
const read = (file: string) => readFileSync(join(src, file), "utf8");

type Guard = { file: string; why: string; has?: RegExp; lacks?: RegExp };

const guards: Guard[] = [
	{
		file: "main.ts",
		has: /requireAccount:\s*async \(\) => undefined/,
		why: "remote hosts need no AO Cloud account",
	},
	{
		file: "main.ts",
		lacks: /requireAccount:[^\n]*\n[^\n]*Sign in to/,
		why: "remote hosts need no AO Cloud account",
	},
	{
		file: "main.ts",
		has: /getAccountId:[^\n]*\?\?\s*LOCAL_REMOTE_ACCOUNT/,
		why: "hosts saved without an AO Cloud session belong to the local account",
	},
	{
		file: "main.ts",
		has: /openExternal:\s*\(url\) => shell\.openExternal\(url\)/,
		why: "the Authentik sign-in opens in the system browser",
	},
	{
		file: "main.ts",
		has: /configureRemoteTokens\(async \(url, oidc\) => \{\s*await updateRemote\(remotesFilePath\(\), url, \{ oidc \}\);?\s*\}\)/,
		why: "a rotated refresh token is saved to remotes.json",
	},
	{
		file: "main.ts",
		has: /protectRefreshTokens\(remotesFilePath\(\)\);/,
		why: "the saved Authentik refresh token is encrypted with the OS keychain",
	},
	{
		file: "main.ts",
		has: /function initAutoUpdates\(\): void \{(?:\s*\/\/[^\n]*)*\s*if \(FORK_DISABLES_AUTO_UPDATES\) return;/,
		why: "the fork build never replaces itself with an official release",
	},
	{
		file: "main.ts",
		has: /const FORK_DISABLES_AUTO_UPDATES = true;/,
		why: "the fork build never replaces itself with an official release",
	},
	{
		file: "main/remote-proxy.ts",
		has: /out\.authorization = `Bearer \$\{currentBearer\(entry\)\}`/,
		why: "proxied HTTP and event-stream requests carry the access token",
	},
	{
		file: "main/remote-proxy.ts",
		has: /headers: \{ authorization: `Bearer \$\{currentBearer\(entry\)\}`/,
		why: "the tunnel WebSocket carries the access token",
	},
	{
		file: "main/remote-proxy.ts",
		lacks: /Bearer \$\{entry\.password\}/,
		why: "a signed-in host must never be sent a leftover password",
	},
	{
		file: "main/remote-proxy.ts",
		has: /stopTokenRenewal\(\);/,
		why: "token renewal stops when the host is disconnected",
	},
	{
		file: "renderer/routes/_shell.tsx",
		has: /if \(!remoteHostsEnabled && routeParams\.hostId\)/,
		why: "a remote host's pages stay open without an AO Cloud session",
	},
	{
		file: "renderer/routes/_shell.tsx",
		lacks: /accountStatus === "unauthenticated"\) && routeParams\.hostId/,
		why: "a remote host's pages stay open without an AO Cloud session",
	},
	{
		file: "api/schema.ts",
		has: /ControllersIdentityAuth: \{\s*clientId: string;\s*issuer: string;\s*type: string;\s*\};/,
		why: "the generated API types describe the identity probe's sign-in",
	},
	{
		file: "api/schema.ts",
		has: /auth\?: components\["schemas"\]\["ControllersIdentityAuth"\];/,
		why: "the generated API types describe the identity probe's sign-in",
	},
];

describe("fork hunks without a test seam", () => {
	it.each(guards)("$file: $why", ({ file, has, lacks, why }) => {
		const source = read(file);
		if (has && !has.test(source)) throw new Error(`${file} no longer matches ${has}.\nFork behaviour at risk: ${why}.`);
		if (lacks && lacks.test(source)) throw new Error(`${file} matches ${lacks} again.\nFork behaviour at risk: ${why}.`);
	});
});

describe("translations", () => {
	const locales = readdirSync(join(src, "renderer/i18n")).filter((name) => name.endsWith(".json"));

	it("finds the locale files", () => {
		expect(locales).toContain("en.json");
		expect(locales.length).toBeGreaterThanOrEqual(9);
	});

	it.each(locales)("%s has the Authentik sign-in hint", (locale) => {
		const messages = JSON.parse(read(`renderer/i18n/${locale}`)) as Record<string, unknown>;
		expect(messages["remote.authentikHint"]).toEqual(expect.stringMatching(/\S/));
	});
});
