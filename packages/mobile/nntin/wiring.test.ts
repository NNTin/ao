import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// NNTin fork: hunks in React Native screens, which this package's tests cannot
// render, and the APK build script, which needs Docker. The behaviour behind
// the screens is tested elsewhere in this folder; these guards only catch a
// merge that drops the hunk.
//
// The guards read source. When one fails after an upstream merge, find where
// the code moved, restore the behaviour, then update the pattern here. Never
// loosen a pattern only to make it pass.

// Vitest runs from packages/mobile.
const root = process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");

type Guard = { file: string; why: string; has: RegExp };

const guards: Guard[] = [
	{
		file: "app/_layout.tsx",
		has: /void initOidc\(\)\.then\(\(\) => setOidcReady\(true\)\);/,
		why: "saved Authentik sign-ins are loaded when the app starts",
	},
	{
		file: "app/_layout.tsx",
		has: /const ready = fontsSettled && themeSettings !== null && oidcReady;/,
		why: "nothing connects before the saved sign-ins are loaded",
	},
	{
		file: "lib/useManualConnect.ts",
		has: /\(\{ hostId, auth \} = await probeIdentityDetails\(target\)\)/,
		why: "Connect manually reads the machine's sign-in method",
	},
	{
		file: "lib/useManualConnect.ts",
		has: /if \(!target\.password && auth && hostId\) \{\s*if \(!await signInToHost\(hostId, auth\)\) return;\s*target\.hostId = hostId;\s*\}/,
		why: "connecting with a blank password signs in with Authentik, and the machine is saved under its host id",
	},
	{
		file: "lib/ManualConnectSheet.tsx",
		has: /placeholder="[^"]*Authentik[^"]*"/,
		why: "the iOS connect form says a blank password signs in with Authentik",
	},
	{
		file: "lib/ManualConnectSheet.android.tsx",
		has: /placeholder="[^"]*Authentik[^"]*"/,
		why: "the Android connect form says a blank password signs in with Authentik",
	},
	{
		file: ".gitignore",
		has: /^\/build\/$/m,
		why: "built APKs are never committed",
	},
	{
		file: "scripts/nntin-build-apk.sh",
		has: /keydir="\$\{AO_ANDROID_KEY_DIR:-\$HOME\/\.config\/ao-android\}"/,
		why: "the release signing key lives outside the repository",
	},
	{
		file: "scripts/nntin-build-apk.sh",
		has: /"\$tools\/apksigner" sign --ks \/keys\/release\.keystore/,
		why: "every APK is signed with the same release key, so it installs over the previous one",
	},
	{
		file: "scripts/nntin-build-apk.sh",
		has: /--ks-pass env:AO_KS_PASS --key-pass env:AO_KS_PASS/,
		why: "the key password is passed through the environment, not on a command line",
	},
];

describe("fork hunks without a test seam", () => {
	it.each(guards)("$file: $why", ({ file, has, why }) => {
		if (!has.test(read(file))) throw new Error(`${file} no longer matches ${has}.\nFork behaviour at risk: ${why}.`);
	});
});

describe("scripts/nntin-build-apk.sh", () => {
	const script = join(root, "scripts/nntin-build-apk.sh");

	it("is executable and parses as bash", () => {
		if (process.platform === "win32") return;
		expect(statSync(script).mode & 0o111).not.toBe(0);
		const check = spawnSync("bash", ["-n", script], { encoding: "utf8" });
		expect(check.stderr).toBe("");
		expect(check.status).toBe(0);
	});

	it("refuses an option it does not know before it touches Docker or the key", () => {
		if (process.platform === "win32") return;
		const run = spawnSync("bash", [script, "--nope"], { encoding: "utf8", env: { ...process.env, AO_ANDROID_KEY_DIR: join(root, "does-not-exist") } });
		expect(run.status).toBe(2);
		expect(run.stderr).toContain("unknown option: --nope");
		expect(() => statSync(join(root, "does-not-exist"))).toThrow();
	});
});
